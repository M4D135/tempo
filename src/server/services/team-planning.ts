import { latestDatedRevision } from '@/lib/dated-revision';
import { requireFeatureEnabled, getFeatureState, lockFeatureConfiguration } from './feature-configuration';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@/generated/prisma/client';
import type { SafeUser } from '@/server/auth';
import { db } from '@/server/db';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { addDays, eachDay, formatLongFr, isValidISODate, todayISO } from '@/lib/dates';
import { managedOrEditorTeamsWhere } from './team-assignment';
import { membershipOverlapsPeriodWhere, storageDateToCivil } from './team-scope';
import { teamMembershipOverlaps } from '@/server/domain/team-membership';
import { audit } from './audit';
import { notify } from './notify';
import { withSerializable } from './transactions';
import { conflict, forbidden, notFound } from './errors';
import { lockTeamOperations } from './team-operations-lock';
import { defaultTeamPlanningSettings, generateTeamPlanning, parseTeamPlanningSettings, planningSettingsAt, simulateTeamPlanning,
  TeamPlanningError, validatePlanningRange, planningShiftAbsence, planningCycle, parsePlannedBreaks, planningSettingsDifferOn, shiftedCycleCodes, type PlanningMember, type PlanningShift, type TeamPlanningRevision } from '@/server/domain/team-planning';
import type { DayPart } from '@/server/domain/duration';
import { resolveDraftShiftTiming, type DraftShiftTiming } from '@/server/domain/team-planning-edit';
import { calculateExpectedAttendance, expectedWindowSource } from './attendance-expected';
import { suggestDraftShiftReplacements } from '@/server/domain/team-planning-replacements';
import { workingTimeContextDays, type WorkingTimeSettings } from '@/server/domain/working-time';

type Tx = Prisma.TransactionClient;
type Actor = Pick<SafeUser, 'id' | 'organizationId' | 'timezone'>;
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const userName = (user: { firstName: string; lastName: string; displayName: string | null }) => user.displayName ?? `${user.firstName} ${user.lastName}`;

/** La même garde est partagée avec échanges et pointage. Le tenant vient toujours de l'acteur. */
export async function requirePlanningTeam(actor: Actor, teamId: string, mode: 'view' | 'manage', tx: Tx = db) {
  const [permissions, active, team] = await Promise.all([
    getFreshEffectivePermissions(actor.id),
    tx.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } }),
    tx.team.findFirst({ where: { id: teamId, organizationId: actor.organizationId, active: true }, include: { ruleEditors: { where: { userId: actor.id } } } }),
  ]);
  if (!active || !permissions) throw forbidden('Votre compte ne permet plus d’accéder au planning.');
  if (!team) throw notFound('Équipe');
  const assignedManager = team.managerId === actor.id || team.ruleEditors.some((editor) => editor.role === 'OWNER' || editor.role === 'DEPUTY');
  const canManage = permissions.has('team.manage') || (permissions.has('coverage.rule.manage.assigned') && assignedManager);
  const today = todayISO(actor.timezone);
  const member = await tx.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId,
    OR: [{ primaryTeamId: teamId }, { memberships: { some: { teamId, ...membershipOverlapsPeriodWhere({ start: today, end: addDays(today, 61) }) } } }] },
    select: { id: true, primaryTeamId: true, memberships: { where: { teamId }, select: { startDate: true, endDate: true } } } });
  const canViewTeam = canManage || permissions.has('calendar.view.all') || (permissions.has('calendar.view.team') && !!member);
  const viewPeriods = canManage || permissions.has('calendar.view.all') || (permissions.has('calendar.view.team') && member?.primaryTeamId === teamId)
    ? null : permissions.has('calendar.view.team') ? (member?.memberships ?? []).map((membership) => ({ startDate: membership.startDate?.toISOString().slice(0, 10) ?? null, endDate: membership.endDate?.toISOString().slice(0, 10) ?? null })) : [];
  if (mode === 'manage' && !canManage) throw forbidden('Seul un responsable autorisé de cette équipe peut modifier son planning.');
  if (mode === 'view' && !canViewTeam && !member) {
    const ownShift = await tx.teamShift.findFirst({ where: { organizationId: actor.organizationId, teamId, userId: actor.id, active: true, draft: { status: 'PUBLISHED' } }, select: { id: true } });
    if (!ownShift) throw forbidden('Aucun planning ne vous est attribué dans cette équipe.');
  }
  return { team, canManage, canViewTeam, viewPeriods };
}

/** `calendarViewAll: false` : liste réservée aux équipes de la personne
 * (cahier de relève, décision D3) ; le planning garde le raccourci. */
export async function listPlanningTeams(actor: Actor, options: { calendarViewAll?: boolean } = {}) {
  const permissions = await getFreshEffectivePermissions(actor.id);
  const viewAll = (options.calendarViewAll ?? true) && permissions?.has('calendar.view.all');
  if (!permissions || !await db.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } })) throw forbidden();
  const today = todayISO(actor.timezone);
  return db.team.findMany({ where: { organizationId: actor.organizationId, active: true,
    ...(!permissions.has('team.manage') && !viewAll ? { OR: [
      ...(permissions.has('coverage.rule.manage.assigned') ? [managedOrEditorTeamsWhere(actor.id)] : []),
      { primaryMembers: { some: { id: actor.id } } }, { memberships: { some: { userId: actor.id, ...membershipOverlapsPeriodWhere({ start: today, end: addDays(today, 61) }) } } },
      { shifts: { some: { userId: actor.id, active: true, draft: { status: 'PUBLISHED' } } } },
    ] } : {}) }, select: { id: true, name: true }, orderBy: { name: 'asc' } });
}

async function revisionsFor(tx: Tx, actor: Actor, teamId: string) {
  const rows = await tx.teamPlanningConfig.findMany({ where: { organizationId: actor.organizationId, teamId }, orderBy: { version: 'asc' } });
  return { rows, head: rows.at(-1)?.version ?? 0, revisions: rows.map((row): TeamPlanningRevision => ({ version: row.version, effectiveFrom: row.effectiveFrom, settings: parseTeamPlanningSettings(row.settings) })) };
}
const memberSelect = {
  id: true, firstName: true, lastName: true, displayName: true, primaryTeamId: true,
  memberships: { select: { teamId: true, startDate: true, endDate: true } },
  workSchedule: { select: { days: true } }, site: { select: { holidayCalendar: { select: { holidays: { select: { date: true } } } } } },
  skills: { where: { skill: { active: true } }, select: { skillId: true, validity: true, skill: { select: { organizationId: true } } } },
} as const;

/** `settings` : réglages simulés sur la période. La fenêtre des services
 * voisins couvre leur plus grand repère de jours d'affilée (relecture
 * croisée du constat R2). */
async function loadPlanningContext(tx: Tx, actor: Actor, teamId: string, start: string, end: string, settings: readonly WorkingTimeSettings[] = []) {
  const margin = workingTimeContextDays(settings);
  const boundaryStart = addDays(start, -margin);
  const boundaryEnd = addDays(end, margin);
  const people = await tx.user.findMany({ where: { organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null, OR: [{ primaryTeamId: teamId }, { memberships: { some: { teamId } } }] },
    select: { ...memberSelect, leaveRequests: { where: { organizationId: actor.organizationId, startDate: { lte: boundaryEnd }, endDate: { gte: boundaryStart }, status: { in: ['APPROVED', 'PENDING', 'CHANGES_REQUESTED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] } },
      select: { id: true, startDate: true, endDate: true, startPart: true, endPart: true, status: true, version: true } } }, orderBy: { id: 'asc' } });
  const members: PlanningMember[] = people.map((person) => ({ id: person.id, primaryTeamId: person.primaryTeamId,
    memberships: person.memberships.map((membership) => ({ teamId: membership.teamId, startDate: storageDateToCivil(membership.startDate), endDate: storageDateToCivil(membership.endDate) })),
    schedule: person.workSchedule?.days, holidays: new Set(person.site?.holidayCalendar?.holidays.map((holiday) => holiday.date) ?? []), requests: person.leaveRequests,
    skillIds: person.skills.filter((skill) => skill.skill.organizationId === actor.organizationId).map((skill) => skill.skillId),
    skillValidity: Object.fromEntries(person.skills.filter((skill) => skill.skill.organizationId === actor.organizationId).map((skill) => [skill.skillId, skill.validity])) }));
  const neighbouringRows = await tx.teamShift.findMany({ where: { organizationId: actor.organizationId, userId: { in: people.map((person) => person.id) }, active: true, draft: { status: 'PUBLISHED' },
    date: { gte: boundaryStart, lte: boundaryEnd }, NOT: { teamId, date: { gte: start, lte: end } } }, orderBy: { id: 'asc' } });
  const assignments = await tx.teamCycleAssignment.findMany({ where: { organizationId: actor.organizationId, teamId, startDate: { lte: end }, OR: [{ endDate: null }, { endDate: { gte: start } }] }, orderBy: { id: 'asc' } });
  const replacedRows = await tx.teamShift.findMany({ where: { organizationId: actor.organizationId, teamId, active: true, draft: { status: 'PUBLISHED' }, date: { gte: start, lte: end } }, orderBy: { id: 'asc' } });
  return { people, members, assignments, neighbouringRows, replacedRows, neighbouringShifts: neighbouringRows.map(toPlanningShift) };
}
function toPlanningShift(row: { id: string; teamId: string; userId: string; date: string; slotCode: string; positionCode: string; startMinute: number; endMinute: number; endDayOffset: number; breakMinutes: number; timeZone: string; startsAt: Date; endsAt: Date; requiredSkillIds: unknown; plannedBreaks?: unknown }): PlanningShift {
  return { ...row, plannedBreaks: parsePlannedBreaks(row.plannedBreaks), requiredSkillIds: Array.isArray(row.requiredSkillIds) ? row.requiredSkillIds.filter((id): id is string => typeof id === 'string') : [] };
}

export async function saveTeamPlanningConfig(actor: Actor, teamId: string, expectedVersion: number, effectiveFrom: string, value: unknown, options: { confirm?: boolean } = {}) {
  const settings = parseTeamPlanningSettings(value);
  validatePlanningRange(effectiveFrom, effectiveFrom, todayISO(settings.timezone));
  return withSerializable(async (tx) => {
    await lockFeatureConfiguration(tx, actor.organizationId);
    await lockTeamOperations(tx, actor.organizationId, teamId, [actor.id]);
    await requirePlanningTeam(actor, teamId, 'manage', tx);
    const current = await revisionsFor(tx, actor, teamId);
    if (current.head !== expectedVersion) throw conflict('stale_config', 'Les paramètres ont changé. Rechargez la page avant de les modifier.');
    const skillIds = [...new Set(settings.positions.flatMap((position) => position.skillIds))];
    if (await tx.skill.count({ where: { id: { in: skillIds }, organizationId: actor.organizationId, active: true } }) !== skillIds.length) throw forbidden('Une compétence sélectionnée n’appartient pas à cette organisation ou est inactive.');
    // Constat G6 et révisions datées (D §13) : avertir avant d'enregistrer une
    // révision qui décale des affectations en cours ou que reprendra une
    // révision déjà programmée plus tard.
    const warnings: string[] = [];
    const later = current.revisions.filter((item) => item.effectiveFrom > effectiveFrom).map((item) => item.effectiveFrom).sort();
    if (later.length) warnings.push(`Une révision déjà programmée au ${formatLongFr(later[0])} reprendra la main à cette date : la nouvelle révision ne s’appliquera que jusqu’à la veille.`);
    const previous = current.revisions.some((item) => item.effectiveFrom <= effectiveFrom) ? planningSettingsAt(current.revisions, effectiveFrom) : null;
    const shifted = previous ? shiftedCycleCodes(previous, settings) : [];
    if (shifted.length) {
      const affected = await tx.teamCycleAssignment.count({ where: { organizationId: actor.organizationId, teamId,
        AND: [{ OR: [{ endDate: null }, { endDate: { gte: effectiveFrom } }] }, { OR: shifted.map((cycleCode) => ({ cycleCode })) }] } });
      if (affected) warnings.push(`Cette révision change l’ancre ou la séquence d’un cycle suivi par ${affected} affectation(s) en cours : leurs jours de cycle seront décalés à partir du ${formatLongFr(effectiveFrom)}.`);
    }
    if (warnings.length && !options.confirm) throw conflict('revision_confirmation', `${warnings.join(' ')} Confirmez pour enregistrer.`);
    const revision = await tx.teamPlanningConfig.create({ data: { organizationId: actor.organizationId, teamId, version: current.head + 1, mode: settings.mode, timeZone: settings.timezone, settings: json(settings), effectiveFrom, createdById: actor.id } });
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'planning_config_created', subjectType: 'Team', subjectId: teamId, data: { version: revision.version, effectiveFrom, ...(warnings.length ? { confirmedWarnings: warnings } : {}) } }, tx);
    return { version: revision.version };
  });
}

export async function saveTeamCycleAssignment(actor: Actor, teamId: string, input: { id?: string; expectedVersion?: number; userId: string; startDate: string; endDate: string | null; offset: number; positionCode: string; cycleCode?: string | null }) {
  if (!isValidISODate(input.startDate) || (input.endDate && (!isValidISODate(input.endDate) || input.endDate < input.startDate)) || !Number.isInteger(input.offset) || input.offset < 0 || input.offset > 83) throw new TeamPlanningError('invalid_assignment', 'Vérifiez les dates et le décalage du cycle (0 à 83 jours).');
  if (!input.id && input.startDate <= todayISO(actor.timezone)) throw new TeamPlanningError('past_assignment', 'Une affectation commence au plus tôt demain.');
  return withSerializable(async (tx) => {
    await requireFeatureEnabled(tx, actor.organizationId, 'team_planning', { teamId });
    await lockTeamOperations(tx, actor.organizationId, teamId, [actor.id, input.userId]);
    await requirePlanningTeam(actor, teamId, 'manage', tx);
    const { revisions } = await revisionsFor(tx, actor, teamId);
    const settings = planningSettingsAt(revisions, input.startDate);
    const cycleCode = input.cycleCode || null;
    const changeDates = [...new Set(revisions.filter((revision) => revision.effectiveFrom > input.startDate && (!input.endDate || revision.effectiveFrom <= input.endDate)).map((revision) => revision.effectiveFrom))];
    for (const date of [input.startDate, ...changeDates]) planningCycle(planningSettingsAt(revisions, date), cycleCode);
    if (!input.id && input.offset >= planningCycle(settings, cycleCode).days.length) throw new TeamPlanningError('invalid_assignment', 'Le jour choisi dépasse la longueur du cycle.');
    if (!settings.positions.some((position) => position.code === input.positionCode)) throw new TeamPlanningError('unknown_position', 'Choisissez un poste défini dans les paramètres de l’équipe.');
    const member = await tx.user.findFirst({ where: { id: input.userId, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null, OR: [{ primaryTeamId: teamId }, { memberships: { some: { teamId } } }] }, select: { id: true } });
    if (!member) throw forbidden('La personne ne fait pas partie de cette équipe.');
    const overlap = await tx.teamCycleAssignment.findFirst({ where: { organizationId: actor.organizationId, teamId, userId: input.userId, ...(input.id ? { id: { not: input.id } } : {}),
      ...(input.endDate ? { startDate: { lte: input.endDate } } : {}), OR: [{ endDate: null }, { endDate: { gte: input.startDate } }] } });
    if (overlap) throw conflict('overlapping_assignment', 'Cette personne a déjà une affectation sur cette période. Terminez-la avant d’en créer une autre.');
    let id = input.id;
    if (id) {
      const existing = await tx.teamCycleAssignment.findFirst({ where: { id, organizationId: actor.organizationId, teamId } });
      if (!existing || !Number.isInteger(input.expectedVersion)) throw forbidden('Rechargez cette affectation avant de la modifier.');
      if (existing.startDate > todayISO(settings.timezone) && input.startDate <= todayISO(settings.timezone)) throw forbidden('Une affectation future ne peut pas être antidatée.');
      if (existing.startDate <= todayISO(settings.timezone) && !(input.userId === existing.userId && input.startDate === existing.startDate && input.offset === existing.offset && input.positionCode === existing.positionCode && cycleCode === existing.cycleCode && input.endDate && input.endDate >= todayISO(settings.timezone)
        && (!existing.endDate || existing.endDate >= todayISO(settings.timezone)))) throw forbidden('Une affectation commencée peut seulement être terminée à une date non passée. Son historique reste conservé.');
      const result = await tx.teamCycleAssignment.updateMany({ where: { id, organizationId: actor.organizationId, teamId, version: input.expectedVersion }, data: { userId: input.userId, startDate: input.startDate, endDate: input.endDate, offset: input.offset, positionCode: input.positionCode, cycleCode, version: { increment: 1 } } });
      if (result.count !== 1) throw conflict('stale_assignment', 'Cette affectation a changé. Rechargez la page.');
    } else {
      id = (await tx.teamCycleAssignment.create({ data: { organizationId: actor.organizationId, teamId, userId: input.userId, startDate: input.startDate, endDate: input.endDate, offset: input.offset, positionCode: input.positionCode, cycleCode } })).id;
    }
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'planning_cycle_assigned', subjectType: 'Team', subjectId: teamId, data: { assignmentId: id, userId: input.userId, startDate: input.startDate, endDate: input.endDate } }, tx);
    return { id };
  });
}

function planningDraftName(value: unknown) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.trim().length > 100) throw new TeamPlanningError('invalid_draft_name', 'Le nom du scénario accepte au maximum 100 caractères.');
  return value.trim() || null;
}

/** Naming and archiving affect only an unpublished scenario, including old ones. */
export async function manageTeamPlanningDraft(actor: Actor, draftId: string, version: number, input: { name?: string; status?: 'DRAFT' | 'ARCHIVED' }) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => key !== 'name' && key !== 'status') || (input.status !== undefined && !['DRAFT', 'ARCHIVED'].includes(input.status))) throw new TeamPlanningError('invalid_draft_update', 'Choisissez un nom ou une action d’archivage valide.');
  const name = input.name === undefined ? undefined : planningDraftName(input.name);
  return withSerializable(async (tx) => {
    await lockFeatureConfiguration(tx, actor.organizationId);
    const initial = await tx.teamPlanningDraft.findFirst({ where: { id: draftId, organizationId: actor.organizationId }, select: { teamId: true } });
    if (!initial) throw notFound('Brouillon');
    await lockTeamOperations(tx, actor.organizationId, initial.teamId, [actor.id]);
    await requirePlanningTeam(actor, initial.teamId, 'manage', tx);
    const result = await tx.teamPlanningDraft.updateMany({ where: { id: draftId, organizationId: actor.organizationId, version, status: { in: ['DRAFT', 'ARCHIVED'] } }, data: { ...(name !== undefined ? { name } : {}), ...(input.status ? { status: input.status } : {}), version: { increment: 1 }, simulationHash: null } });
    if (result.count !== 1) throw conflict('stale_draft', 'Ce scénario a changé ou est déjà publié. Rechargez la liste.');
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'planning_draft_managed', subjectType: 'TeamPlanningDraft', subjectId: draftId, data: { previousVersion: version, ...input } }, tx);
    return { id: draftId, version: version + 1 };
  });
}

/** Starts from the live day; already-started services never enter the draft. */
export async function createTodayPlanningAdjustment(actor: Actor, teamId: string, configVersion: number) {
  return withSerializable(async (tx) => {
    await requireFeatureEnabled(tx, actor.organizationId, 'team_planning', { teamId });
    await lockTeamOperations(tx, actor.organizationId, teamId, [actor.id]);
    await requirePlanningTeam(actor, teamId, 'manage', tx);
    const config = await revisionsFor(tx, actor, teamId);
    if (config.head !== configVersion) throw conflict('stale_config', 'Les paramètres ont changé. Rechargez le planning.');
    const now = new Date();
    // Une révision entre en vigueur à sa date civile dans le fuseau qu’elle
    // définit. Un changement de fuseau programmé ne déplace pas le jour actuel.
    const appliedRevisions = config.revisions.filter((revision) => revision.effectiveFrom <= todayISO(revision.settings.timezone, now));
    const activeRevision = latestDatedRevision(appliedRevisions, '9999-12-31');
    if (!activeRevision) throw new TeamPlanningError('missing_configuration', 'Aucun paramétrage ne s’applique encore à la journée locale de cette équipe.');
    const timeZone = activeRevision.settings.timezone;
    const today = todayISO(timeZone, now);
    const rows = await tx.teamShift.findMany({ where: { organizationId: actor.organizationId, teamId, active: true, date: today, draft: { status: 'PUBLISHED' } }, orderBy: { id: 'asc' } });
    if (rows.length > 12_000) throw new TeamPlanningError('planning_too_large', 'Cette journée dépasse le nombre de services pris en charge.');
    const protectedShiftIds = rows.filter((row) => row.startsAt <= now).map((row) => row.id);
    const mutable = rows.filter((row) => row.startsAt > now);
    const source = { kind: 'published', fingerprint: publishedPlanningFingerprint(rows.map((row) => ({ ...toPlanningShift(row), version: row.version }))) };
    const draft = await tx.teamPlanningDraft.create({ data: { organizationId: actor.organizationId, teamId, startDate: today, endDate: today, configVersion: config.head, name: `Ajustement du ${today}`, settingsSnapshot: json({ revisions: appliedRevisions, source, todayAdjustment: { protectedShiftIds, timeZone } }), createdById: actor.id } });
    if (mutable.length) await tx.teamShift.createMany({ data: mutable.map((row) => ({ id: randomUUID(), organizationId: actor.organizationId, teamId, draftId: draft.id, userId: row.userId, date: row.date, slotCode: row.slotCode, positionCode: row.positionCode, startMinute: row.startMinute, endMinute: row.endMinute, endDayOffset: row.endDayOffset, breakMinutes: row.breakMinutes, plannedBreaks: json(row.plannedBreaks), timeZone: row.timeZone, startsAt: row.startsAt, endsAt: row.endsAt, requiredSkillIds: json(row.requiredSkillIds) })) });
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'planning_today_prepared', subjectType: 'TeamPlanningDraft', subjectId: draft.id, data: { teamId, date: today, timeZone, editableShifts: mutable.length, protectedShiftIds } }, tx);
    return { id: draft.id, version: draft.version, date: today, timeZone };
  });
}

/** Empreinte des entrées de génération (constat G1) : la génération se calcule
 * hors verrou, puis l'écriture vérifie sous verrou que rien n'a changé. */
function generationFingerprint(config: Awaited<ReturnType<typeof revisionsFor>>, context: Awaited<ReturnType<typeof loadPlanningContext>>) {
  return createHash('sha256').update(JSON.stringify({ config: config.revisions, members: context.members.map((member) => ({ ...member, holidays: [...member.holidays].sort() })), assignments: context.assignments })).digest('hex');
}
export async function generateTeamPlanningDraft(actor: Actor, teamId: string, input: { startDate: string; endDate: string; configVersion: number; name?: string }) {
  validatePlanningRange(input.startDate, input.endDate, todayISO(actor.timezone));
  const read = async (tx: Tx) => {
    await requirePlanningTeam(actor, teamId, 'manage', tx);
    const config = await revisionsFor(tx, actor, teamId);
    if (config.head !== input.configVersion) throw conflict('stale_config', 'Les paramètres ont changé. Rechargez-les avant de générer.');
    return { config, context: await loadPlanningContext(tx, actor, teamId, input.startDate, input.endDate, config.revisions.map((revision) => revision.settings)) };
  };
  const prepared = await db.$transaction(async (tx) => {
    await requireFeatureEnabled(tx, actor.organizationId, 'team_planning', { teamId });
    return read(tx);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 20_000 });
  const { config, context } = prepared;
  const settings = planningSettingsAt(config.revisions, input.startDate);
  const shifts = generateTeamPlanning({ teamId, start: input.startDate, end: input.endDate, settings, revisions: config.revisions, members: context.members, assignments: context.assignments });
  if (shifts.length > 12_000) throw new TeamPlanningError('planning_too_large', 'Réduisez la période pour générer moins de 12 000 créneaux.');
  return withSerializable(async (tx) => {
    await requireFeatureEnabled(tx, actor.organizationId, 'team_planning', { teamId });
    await lockTeamOperations(tx, actor.organizationId, teamId, [actor.id]);
    const current = await read(tx);
    if (generationFingerprint(current.config, current.context) !== generationFingerprint(config, context)) throw conflict('planning_changed', 'L’équipe, ses affectations ou ses absences ont changé pendant la génération. Relancez-la.');
    const draft = await tx.teamPlanningDraft.create({ data: { organizationId: actor.organizationId, teamId, startDate: input.startDate, endDate: input.endDate, configVersion: config.head, name: planningDraftName(input.name), settingsSnapshot: json({ revisions: config.revisions }), createdById: actor.id } });
    if (shifts.length) await tx.teamShift.createMany({ data: shifts.map((shift) => ({ ...shift, id: randomUUID(), organizationId: actor.organizationId, draftId: draft.id, plannedBreaks: json(shift.plannedBreaks ?? []), requiredSkillIds: json(shift.requiredSkillIds) })) });
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'planning_draft_generated', subjectType: 'TeamPlanningDraft', subjectId: draft.id, data: { teamId, shiftCount: shifts.length, startDate: input.startDate, endDate: input.endDate } }, tx);
    return { id: draft.id, version: draft.version };
  });
}

function publishedPlanningFingerprint(rows: readonly (PlanningShift & { version?: number })[]) {
  return createHash('sha256').update(JSON.stringify([...rows].sort((a, b) => a.id.localeCompare(b.id)).map((row) => ({
    id: row.id, version: 'version' in row ? row.version : null, userId: row.userId, date: row.date, slotCode: row.slotCode, positionCode: row.positionCode,
    startMinute: row.startMinute, endMinute: row.endMinute, endDayOffset: row.endDayOffset, breakMinutes: row.breakMinutes, ...(row.plannedBreaks?.length ? { plannedBreaks: row.plannedBreaks } : {}),
    startsAt: new Date(row.startsAt).toISOString(), endsAt: new Date(row.endsAt).toISOString(), timeZone: row.timeZone, requiredSkillIds: row.requiredSkillIds,
  })))).digest('hex');
}

/** Reprendre le publié garde ses exceptions, sans modifier un seul service actif. */
export async function copyPublishedTeamPlanningDraft(actor: Actor, teamId: string, input: { startDate: string; endDate: string; configVersion: number; name?: string }) {
  validatePlanningRange(input.startDate, input.endDate, todayISO(actor.timezone));
  return withSerializable(async (tx) => {
    await requireFeatureEnabled(tx, actor.organizationId, 'team_planning', { teamId });
    await lockTeamOperations(tx, actor.organizationId, teamId, [actor.id]);
    await requirePlanningTeam(actor, teamId, 'manage', tx);
    const config = await revisionsFor(tx, actor, teamId);
    if (config.head !== input.configVersion) throw conflict('stale_config', 'Les paramètres ont changé. Rechargez-les avant de reprendre le planning.');
    for (const date of eachDay(input.startDate, input.endDate)) planningSettingsAt(config.revisions, date);
    const windows = await tx.teamPlanningDraft.findMany({ where: { organizationId: actor.organizationId, teamId, status: 'PUBLISHED', startDate: { lte: input.endDate }, endDate: { gte: input.startDate } }, select: { startDate: true, endDate: true } });
    if (eachDay(input.startDate, input.endDate).some((date) => !windows.some((window) => window.startDate <= date && window.endDate >= date))) {
      throw new TeamPlanningError('unpublished_period', 'Pour reprendre le planning, choisissez une période entièrement publiée. Pour une nouvelle période, générez un brouillon à partir des cycles.');
    }
    const rows = await tx.teamShift.findMany({ where: { organizationId: actor.organizationId, teamId, active: true, draft: { status: 'PUBLISHED' }, date: { gte: input.startDate, lte: input.endDate } }, orderBy: { id: 'asc' } });
    if (rows.length > 12_000) throw new TeamPlanningError('planning_too_large', 'Réduisez la période pour reprendre moins de 12 000 créneaux.');
    if (rows.some((row) => row.startsAt <= new Date())) throw conflict('started_shift', 'Un service a déjà commencé. Reprenez une période future.');
    const source = { kind: 'published', fingerprint: publishedPlanningFingerprint(rows.map((row) => ({ ...toPlanningShift(row), version: row.version }))) };
    const draft = await tx.teamPlanningDraft.create({ data: { organizationId: actor.organizationId, teamId, startDate: input.startDate, endDate: input.endDate, configVersion: config.head, name: planningDraftName(input.name),
      settingsSnapshot: json({ revisions: config.revisions, source }), createdById: actor.id } });
    if (rows.length) await tx.teamShift.createMany({ data: rows.map((row) => ({ id: randomUUID(), organizationId: actor.organizationId, teamId, draftId: draft.id, active: false, version: 1, userId: row.userId, date: row.date, slotCode: row.slotCode, positionCode: row.positionCode, startMinute: row.startMinute, endMinute: row.endMinute, endDayOffset: row.endDayOffset, breakMinutes: row.breakMinutes, plannedBreaks: json(row.plannedBreaks), timeZone: row.timeZone, startsAt: row.startsAt, endsAt: row.endsAt, requiredSkillIds: json(row.requiredSkillIds) })) });
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'planning_draft_copied', subjectType: 'TeamPlanningDraft', subjectId: draft.id,
      data: { teamId, shiftCount: rows.length, startDate: input.startDate, endDate: input.endDate } }, tx);
    return { id: draft.id, version: draft.version };
  });
}

async function lockedDraft(tx: Tx, actor: Actor, draftId: string, version: number, extraUserIds: string[] = []) {
  return draftFor(tx, actor, draftId, version, extraUserIds, true);
}
/** Constat G1 : lecture sans verrou pour les calculs (simulation, suggestions) ;
 * le verrou n'est pris que pour vérifier l'empreinte des entrées et écrire. */
async function readDraft(tx: Tx, actor: Actor, draftId: string, version: number) {
  return draftFor(tx, actor, draftId, version, [], false);
}
async function draftFor(tx: Tx, actor: Actor, draftId: string, version: number, extraUserIds: string[], lock: boolean) {
  const initial = await tx.teamPlanningDraft.findFirst({ where: { id: draftId, organizationId: actor.organizationId } });
  if (!initial) throw notFound('Brouillon');
  await requireFeatureEnabled(tx, actor.organizationId, 'team_planning', { teamId: initial.teamId });
  if (lock) {
    const rows = await tx.teamShift.findMany({ where: { organizationId: actor.organizationId, OR: [{ draftId }, { teamId: initial.teamId, active: true, date: { gte: initial.startDate, lte: initial.endDate } }] }, select: { userId: true } });
    await lockTeamOperations(tx, actor.organizationId, initial.teamId, [actor.id, ...extraUserIds, ...rows.map((row) => row.userId)]);
  }
  await requirePlanningTeam(actor, initial.teamId, 'manage', tx);
  const draft = await tx.teamPlanningDraft.findFirst({ where: { id: draftId, organizationId: actor.organizationId } });
  if (!draft || draft.status !== 'DRAFT' || draft.version !== version) throw conflict('stale_draft', 'Ce brouillon a changé ou a déjà été publié. Rechargez le planning.');
  const snapshot = draft.settingsSnapshot as unknown as { revisions: TeamPlanningRevision[]; todayAdjustment?: { timeZone?: string } };
  if (snapshot.todayAdjustment) {
    validatePlanningRange(draft.startDate, draft.endDate);
    // Les premiers ajustements sans fuseau explicite gardent celui des
    // paramètres capturés, indépendamment du profil du responsable actuel.
    const timeZone = snapshot.todayAdjustment.timeZone ?? planningSettingsAt(snapshot.revisions, draft.startDate).timezone;
    if (draft.startDate !== todayISO(timeZone) || draft.endDate !== draft.startDate) throw conflict('expired_adjustment', 'Cet ajustement concernait une autre journée locale de l’équipe. Archivez-le et préparez les services à venir.');
  }
  else validatePlanningRange(draft.startDate, draft.endDate, todayISO(actor.timezone));
  return draft;
}
export async function updateTeamPlanningDraftShift(actor: Actor, draftId: string, version: number, input: { shiftId: string; remove: true } | { shiftId?: string; userId: string; date: string; slotCode: string; positionCode: string; timing?: DraftShiftTiming }) {
  return withSerializable(async (tx) => {
    const draft = await lockedDraft(tx, actor, draftId, version, 'userId' in input ? [input.userId] : []);
    if ('remove' in input) {
      const result = await tx.teamShift.deleteMany({ where: { id: input.shiftId, draftId, organizationId: actor.organizationId, active: false } });
      if (result.count !== 1) throw notFound('Créneau');
    } else {
      if (!isValidISODate(input.date) || input.date < draft.startDate || input.date > draft.endDate) throw new TeamPlanningError('outside_draft', 'Le créneau doit rester dans la période du brouillon.');
      const snapshot = draft.settingsSnapshot as unknown as { revisions: TeamPlanningRevision[] };
      const settings = planningSettingsAt(snapshot.revisions, input.date);
      const slot = settings.slots.find((slot) => slot.code === input.slotCode);
      const position = settings.positions.find((position) => position.code === input.positionCode);
      if (!slot || !position) throw new TeamPlanningError('unknown_slot', 'Choisissez un poste et un créneau de ce brouillon.');
      const person = await tx.user.findFirst({ where: { id: input.userId, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null, OR: [{ primaryTeamId: draft.teamId }, { memberships: { some: { teamId: draft.teamId } } }] }, select: { id: true } });
      if (!person) throw forbidden('Cette personne ne fait pas partie de l’équipe.');
      const timing = resolveDraftShiftTiming(settings, slot, input.date, input.timing);
      if ((draft.settingsSnapshot as { todayAdjustment?: unknown }).todayAdjustment && timing.startsAt <= new Date()) throw conflict('started_shift', 'Choisissez un horaire de début encore à venir. Les services commencés restent conservés.');
      const data = { userId: input.userId, date: input.date, slotCode: slot.code, positionCode: position.code, ...timing, plannedBreaks: json(timing.plannedBreaks ?? []), requiredSkillIds: json(position.skillIds) };
      if (input.shiftId) {
        const result = await tx.teamShift.updateMany({ where: { id: input.shiftId, draftId, organizationId: actor.organizationId, active: false }, data: { ...data, version: { increment: 1 } } });
        if (result.count !== 1) throw notFound('Créneau');
      } else await tx.teamShift.create({ data: { ...data, organizationId: actor.organizationId, teamId: draft.teamId, draftId } });
    }
    await tx.teamPlanningDraft.update({ where: { id: draftId }, data: { version: { increment: 1 }, simulationHash: null } });
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'planning_draft_edited', subjectType: 'TeamPlanningDraft', subjectId: draftId,
      data: { previousVersion: version, shiftId: 'shiftId' in input ? input.shiftId ?? null : null, operation: 'remove' in input ? 'remove' : input.shiftId ? 'update' : 'add', ...('remove' in input ? {} : { userId: input.userId, date: input.date, customTiming: !!input.timing }) } }, tx);
    return { version: version + 1 };
  });
}

type DraftRow = Awaited<ReturnType<typeof lockedDraft>>;
type DraftInputs = { draft: DraftRow; config: Awaited<ReturnType<typeof revisionsFor>>; context: Awaited<ReturnType<typeof loadPlanningContext>>; rows: Awaited<ReturnType<Tx['teamShift']['findMany']>>; publishedWindows: { startDate: string; endDate: string }[] };
async function loadDraftInputs(tx: Tx, actor: Actor, draft: DraftRow): Promise<DraftInputs> {
  const config = await revisionsFor(tx, actor, draft.teamId);
  if (config.head !== draft.configVersion && planningSettingsDifferOn((draft.settingsSnapshot as unknown as { revisions: TeamPlanningRevision[] }).revisions, config.revisions, draft.startDate, draft.endDate)) throw conflict('stale_config', 'Les paramètres de cette période ont changé depuis la génération. Générez un nouveau brouillon.');
  const snapshot = draft.settingsSnapshot as unknown as { revisions: TeamPlanningRevision[] };
  const context = await loadPlanningContext(tx, actor, draft.teamId, draft.startDate, draft.endDate, snapshot.revisions.map((revision) => revision.settings));
  const rows = await tx.teamShift.findMany({ where: { organizationId: actor.organizationId, draftId: draft.id, active: false }, orderBy: { id: 'asc' } });
  // Constat R6 : dates déjà publiées, pour distinguer un changement d'une première publication.
  const publishedWindows = await tx.teamPlanningDraft.findMany({ where: { organizationId: actor.organizationId, teamId: draft.teamId, status: 'PUBLISHED', startDate: { lte: draft.endDate }, endDate: { gte: draft.startDate } },
    select: { startDate: true, endDate: true }, orderBy: [{ startDate: 'asc' }, { endDate: 'asc' }] });
  return { draft, config, context, rows, publishedWindows };
}
/** Empreinte des seules entrées de la simulation : relue sous verrou, elle
 * prouve que le calcul fait hors verrou reste valable (constat G1). */
function draftInputsFingerprint({ draft, config, context, rows, publishedWindows }: DraftInputs) {
  return createHash('sha256').update(JSON.stringify({ draft: { id: draft.id, version: draft.version, configVersion: draft.configVersion }, config: config.revisions, rows,
    members: context.members.map((member) => ({ ...member, holidays: [...member.holidays].sort() })), assignments: context.assignments, neighbouringRows: context.neighbouringRows, replacedRows: context.replacedRows, publishedWindows })).digest('hex');
}
function simulateDraft({ draft, config, context, rows, publishedWindows }: DraftInputs) {
  const snapshot = draft.settingsSnapshot as unknown as { revisions: TeamPlanningRevision[]; source?: { kind: string; fingerprint: string }; todayAdjustment?: { protectedShiftIds: string[] } };
  if (snapshot.source?.kind === 'published' && snapshot.source.fingerprint !== publishedPlanningFingerprint(context.replacedRows.map((row) => ({ ...toPlanningShift(row), version: row.version })))) {
    throw conflict('published_source_changed', 'Le planning publié a changé depuis sa reprise. Reprenez sa dernière version dans un nouveau brouillon avant de publier.');
  }
  const settings = planningSettingsAt(snapshot.revisions, draft.startDate);
  const protectedIds = new Set(snapshot.todayAdjustment?.protectedShiftIds ?? []);
  const fixed = context.replacedRows.filter((row) => protectedIds.has(row.id)).map(toPlanningShift);
  const publishedDates = new Set(eachDay(draft.startDate, draft.endDate).filter((date) => publishedWindows.some((window) => window.startDate <= date && window.endDate >= date)));
  const simulation = simulateTeamPlanning({ teamId: draft.teamId, start: draft.startDate, end: draft.endDate, settings, revisions: snapshot.revisions, shifts: [...rows.map(toPlanningShift), ...fixed], members: context.members, neighbouringShifts: context.neighbouringShifts, ...(snapshot.todayAdjustment ? { asOf: new Date() } : {}),
    changeNotice: { previous: context.replacedRows.map(toPlanningShift), publishedDates, now: new Date() } });
  // A pre-existing warning cannot authorize changing a protected service. Its own
  // historical issues remain visible; conflicts involving a new service still block.
  if (snapshot.todayAdjustment) {
    simulation.issues = simulation.issues.map((issue) => issue.shiftId && protectedIds.has(issue.shiftId) && issue.code !== 'overlap' ? { ...issue, level: 'warn' as const } : issue);
    simulation.canPublish = !simulation.issues.some((issue) => issue.level === 'block');
  }
  const hash = createHash('sha256').update(JSON.stringify({ draft: { id: draft.id, version: draft.version, configVersion: draft.configVersion }, config: config.revisions, rows,
    simulation: { issues: simulation.issues, coverage: simulation.coverage }, members: context.members.map((member) => ({ ...member, holidays: [...member.holidays].sort() })), assignments: context.assignments, neighbouringRows: context.neighbouringRows, replacedRows: context.replacedRows })).digest('hex');
  return { ...simulation, hash, rows, protectedShiftIds: [...protectedIds] };
}

export async function getTeamPlanningDraftReplacementSuggestions(actor: Actor, draftId: string, version: number, shiftId: string) {
  // Constat G1 : les suggestions ne font que lire ; aucun verrou d'équipe.
  return db.$transaction(async (tx) => {
    const draft = await readDraft(tx, actor, draftId, version);
    const config = await revisionsFor(tx, actor, draft.teamId);
    if (config.head !== draft.configVersion && planningSettingsDifferOn((draft.settingsSnapshot as unknown as { revisions: TeamPlanningRevision[] }).revisions, config.revisions, draft.startDate, draft.endDate)) throw conflict('stale_config', 'Les paramètres de cette période ont changé. Préparez un nouveau brouillon avant de chercher un remplacement.');
    const snapshot = draft.settingsSnapshot as unknown as { revisions: TeamPlanningRevision[]; todayAdjustment?: { protectedShiftIds: string[] } };
    const context = await loadPlanningContext(tx, actor, draft.teamId, draft.startDate, draft.endDate, snapshot.revisions.map((revision) => revision.settings));
    if (context.members.length > 300) throw new TeamPlanningError('too_many_candidates', 'La recherche de remplaçants est limitée aux équipes de 300 personnes. Choisissez une personne dans le formulaire puis simulez le brouillon.');
    const rows = await tx.teamShift.findMany({ where: { organizationId: actor.organizationId, draftId, active: false }, orderBy: { id: 'asc' } });
    const shift = rows.find((row) => row.id === shiftId);
    if (!shift) throw notFound('Service du brouillon');
    const revisions = snapshot.revisions;
    const protectedIds = new Set(snapshot.todayAdjustment?.protectedShiftIds ?? []);
    const protectedShifts = context.replacedRows.filter((row) => protectedIds.has(row.id)).map(toPlanningShift);
    const names = new Map(context.people.map((person) => [person.id, userName(person)]));
    const candidates = suggestDraftShiftReplacements({ teamId: draft.teamId, start: draft.startDate, end: draft.endDate, shift: toPlanningShift(shift), shifts: rows.map(toPlanningShift),
      revisions, members: context.members.map((member) => ({ ...member, name: names.get(member.id)! })), neighbouringShifts: [...context.neighbouringShifts, ...protectedShifts], assignments: context.assignments });
    return { draftVersion: version, shiftId, checkedAt: new Date().toISOString(), candidates };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 20_000 });
}
/** Constat G1 : lecture puis calcul hors verrou ; le verrou ne sert qu'à
 * vérifier que les entrées n'ont pas changé, puis à écrire l'empreinte. */
async function readDraftInputs(actor: Actor, draftId: string, version: number) {
  return db.$transaction(async (tx) => loadDraftInputs(tx, actor, await readDraft(tx, actor, draftId, version)),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 20_000 });
}
async function assertDraftInputsUnchanged(tx: Tx, actor: Actor, draft: DraftRow, inputs: DraftInputs, message: string) {
  if (draftInputsFingerprint(await loadDraftInputs(tx, actor, draft)) !== draftInputsFingerprint(inputs)) throw conflict('stale_simulation', message);
}
export async function simulateTeamPlanningDraft(actor: Actor, draftId: string, version: number) {
  const inputs = await readDraftInputs(actor, draftId, version);
  const result = simulateDraft(inputs);
  return withSerializable(async (tx) => {
    const draft = await lockedDraft(tx, actor, draftId, version);
    await assertDraftInputsUnchanged(tx, actor, draft, inputs, 'Le planning ou les disponibilités ont changé pendant la simulation. Relancez-la.');
    const simulation = { issues: result.issues, coverage: result.coverage, canPublish: result.canPublish, totalMinutes: result.totalMinutes, shiftCount: result.shiftCount, hash: result.hash };
    await tx.teamPlanningDraft.update({ where: { id: draftId }, data: { simulationHash: simulation.hash } });
    return simulation;
  });
}
export async function publishTeamPlanningDraft(actor: Actor, draftId: string, version: number, simulationHash: string, exceptionReason?: string) {
  const inputs = await readDraftInputs(actor, draftId, version);
  const simulation = simulateDraft(inputs);
  return withSerializable(async (tx) => {
    const draft = await lockedDraft(tx, actor, draftId, version);
    await assertDraftInputsUnchanged(tx, actor, draft, inputs, 'Le planning ou les disponibilités ont changé. Relancez la simulation avant de publier.');
    if (!simulationHash || draft.simulationHash !== simulationHash || simulation.hash !== simulationHash) throw conflict('stale_simulation', 'Le planning ou les disponibilités ont changé. Relancez la simulation avant de publier.');
    if (!simulation.canPublish) throw new TeamPlanningError('blocked_planning', 'Corrigez les points bloquants de la simulation avant de publier.');
    const warnings = simulation.issues.filter((issue) => issue.level === 'warn');
    const reason = typeof exceptionReason === 'string' ? exceptionReason.trim() : '';
    if (warnings.length && (reason.length < 10 || reason.length > 1000)) throw new TeamPlanningError('exception_reason_required', 'Expliquez en 10 à 1 000 caractères pourquoi les avertissements peuvent être acceptés.');
    if (simulation.rows.some((shift) => shift.startsAt <= new Date())) throw conflict('started_shift', 'Un créneau a déjà commencé. Générez une nouvelle période future.');
    const removed = await tx.teamShift.findMany({ where: { organizationId: actor.organizationId, teamId: draft.teamId, active: true, id: { notIn: simulation.protectedShiftIds }, date: { gte: draft.startDate, lte: draft.endDate }, draft: { status: 'PUBLISHED' } }, select: { id: true, userId: true, startsAt: true } });
    if (removed.some((shift) => shift.startsAt <= new Date())) throw conflict('started_shift', 'Un service à remplacer a déjà commencé. Il doit rester conservé.');
    await tx.teamShift.updateMany({ where: { id: { in: removed.map((shift) => shift.id) }, organizationId: actor.organizationId, active: true }, data: { active: false, version: { increment: 1 } } });
    const published = await tx.teamPlanningDraft.updateMany({ where: { id: draftId, organizationId: actor.organizationId, status: 'DRAFT', version, configVersion: draft.configVersion }, data: { status: 'PUBLISHED', version: { increment: 1 }, publishedAt: new Date(), publishedById: actor.id } });
    if (published.count !== 1) throw conflict('stale_draft', 'Ce planning a déjà changé. Rechargez la page.');
    await tx.teamShift.updateMany({ where: { organizationId: actor.organizationId, draftId }, data: { active: true } });
    // Constat R6 : les changements et, sur décision de David, les premières
    // publications dans le délai de prévenance sont comptés à part ; le motif
    // saisi et les avertissements acceptés sont conservés.
    const shortNotice = warnings.filter((issue) => issue.code === 'short_notice');
    const changedUsers = new Set(shortNotice.filter((issue) => !issue.firstPublication).map((issue) => issue.userId));
    const firstPublishedUsers = new Set(shortNotice.filter((issue) => issue.firstPublication).map((issue) => issue.userId));
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'planning_published', subjectType: 'TeamPlanningDraft', subjectId: draftId,
      data: { teamId: draft.teamId, startDate: draft.startDate, endDate: draft.endDate, shiftCount: simulation.shiftCount, replacedShifts: removed.length, warnings: warnings.length, acceptedWarnings: json(warnings), exceptionReason: warnings.length ? reason : null, protectedShiftIds: simulation.protectedShiftIds,
        shortNoticeChanges: shortNotice.filter((issue) => !issue.firstPublication).length, shortNoticePublications: shortNotice.filter((issue) => issue.firstPublication).length } }, tx);
    for (const userId of new Set([...simulation.rows.map((shift) => shift.userId), ...removed.map((shift) => shift.userId)])) await notify({ organizationId: actor.organizationId, userId, type: 'planning_published', title: 'Votre planning d’équipe a été publié',
      body: `Période du ${draft.startDate} au ${draft.endDate}.${changedUsers.has(userId) ? ' Un de vos services des prochains jours a changé : vérifiez vos horaires.' : firstPublishedUsers.has(userId) ? ' Un de vos services des prochains jours vient d’être publié : vérifiez vos horaires.' : ''}`, actionUrl: `/planning-equipe?equipe=${draft.teamId}`, sourceKey: `planning:${draftId}:published:${version + 1}` }, tx);
    return { id: draftId, version: version + 1 };
  });
}

export async function getTeamPlanningWorkspace(actor: Actor, teamId: string, start: string, end: string, draftQuery: { search?: string; page?: number; status?: 'DRAFT' | 'ARCHIVED'; periodOnly?: boolean } = {}) {
  const draftSearch = typeof draftQuery.search === 'string' ? draftQuery.search.trim().slice(0, 100) : '';
  const draftPage = Number.isSafeInteger(draftQuery.page) && draftQuery.page! > 0 ? Math.min(draftQuery.page!, 10000) : 1;
  const draftStatus = draftQuery.status === 'ARCHIVED' ? 'ARCHIVED' : 'DRAFT';
  validatePlanningRange(start, end);
  const access = await requirePlanningTeam(actor, teamId, 'view');
  const features = await getFeatureState(actor.organizationId, { teamId });
  const config = await revisionsFor(db, actor, teamId);
  const settings = config.revisions.length ? planningSettingsAt(config.revisions, config.revisions.some((revision) => revision.effectiveFrom <= start) ? start : config.revisions[0].effectiveFrom) : defaultTeamPlanningSettings(addDays(todayISO(actor.timezone), 1), actor.timezone);
  const [published, drafts, people, assignments, skills, publishedWindows] = await Promise.all([
    db.teamShift.findMany({ where: { organizationId: actor.organizationId, teamId, active: true, date: { gte: start, lte: end }, draft: { status: 'PUBLISHED' }, ...(!access.canViewTeam ? { userId: actor.id } : {}) },
      include: { user: { select: { firstName: true, lastName: true, displayName: true } } }, orderBy: [{ date: 'asc' }, { startMinute: 'asc' }, { userId: 'asc' }] }),
    access.canManage ? db.teamPlanningDraft.findMany({ where: { organizationId: actor.organizationId, teamId, status: draftStatus, ...(draftSearch ? { OR: [{ name: { contains: draftSearch, mode: 'insensitive' as const } }, { startDate: { contains: draftSearch } }, { endDate: { contains: draftSearch } }] } : {}), ...(draftQuery.periodOnly ? { startDate: { lte: end }, endDate: { gte: start } } : {}) }, include: { shifts: { orderBy: [{ date: 'asc' }, { startMinute: 'asc' }], include: { user: { select: { firstName: true, lastName: true, displayName: true } } } } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (draftPage - 1) * 10, take: 11 }) : [],
    access.canManage ? db.user.findMany({ where: { organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null, OR: [{ primaryTeamId: teamId }, { memberships: { some: { teamId } } }] }, select: { id: true, firstName: true, lastName: true, displayName: true }, orderBy: { firstName: 'asc' } }) : [],
    access.canManage ? db.teamCycleAssignment.findMany({ where: { organizationId: actor.organizationId, teamId }, orderBy: [{ startDate: 'asc' }, { userId: 'asc' }] }) : [],
    access.canManage ? db.skill.findMany({ where: { organizationId: actor.organizationId, active: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }) : [],
    db.teamPlanningDraft.findMany({ where: { organizationId: actor.organizationId, teamId, status: 'PUBLISHED', startDate: { lte: end }, endDate: { gte: start } }, select: { id: true, startDate: true, endDate: true, settingsSnapshot: true, publishedAt: true }, orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }] }),
  ]);
  let currentSimulation = null;
  if (access.canManage && publishedWindows.length) {
    const revisions: TeamPlanningRevision[] = [{ version: 0, effectiveFrom: start, settings }];
    const coverageDates = new Set<string>();
    for (const date of eachDay(start, end)) {
      const window = publishedWindows.find((window) => window.startDate <= date && window.endDate >= date);
      if (!window) continue;
      coverageDates.add(date);
      const snapshot = window.settingsSnapshot as unknown as { revisions: TeamPlanningRevision[] };
      revisions.push({ version: 1, effectiveFrom: date, settings: planningSettingsAt(snapshot.revisions, date) });
    }
    const context = await loadPlanningContext(db, actor, teamId, start, end, revisions.map((revision) => revision.settings));
    currentSimulation = simulateTeamPlanning({ teamId, start, end, settings, revisions, coverageDates, shifts: published.map(toPlanningShift), members: context.members, neighbouringShifts: context.neighbouringShifts });
  }
  const snapshots = new Map([...publishedWindows, ...drafts].map((draft) => [draft.id, (draft.settingsSnapshot as unknown as { revisions: TeamPlanningRevision[] }).revisions]));
  const shiftLabels = (shift: typeof published[number]) => {
    const revisions = snapshots.get(shift.draftId);
    const snapshot = revisions ? planningSettingsAt(revisions, shift.date) : settings;
    return { slotLabel: snapshot.slots.find((slot) => slot.code === shift.slotCode)?.label ?? shift.slotCode, positionLabel: snapshot.positions.find((position) => position.code === shift.positionCode)?.label ?? shift.positionCode };
  };
  const serialShift = (shift: typeof published[number]) => ({ ...shiftLabels(shift), id: shift.id, version: shift.version, userId: shift.userId, userName: userName(shift.user), date: shift.date, slotCode: shift.slotCode, positionCode: shift.positionCode,
    startMinute: shift.startMinute, endMinute: shift.endMinute, endDayOffset: shift.endDayOffset, breakMinutes: shift.breakMinutes, plannedBreaks: parsePlannedBreaks(shift.plannedBreaks), startsAt: shift.startsAt.toISOString(), endsAt: shift.endsAt.toISOString(), timeZone: shift.timeZone });
  return { features: features.enabled, team: { id: access.team.id, name: access.team.name }, canManage: access.canManage, canViewTeam: access.canViewTeam, configVersion: config.head,
    settings, currentSimulation, draftQuery: { search: draftSearch, page: draftPage, status: draftStatus, periodOnly: !!draftQuery.periodOnly, hasNext: drafts.length > 10 },
    revisions: access.canManage ? config.revisions : [], published: published.filter((shift) => shift.userId === actor.id || access.viewPeriods === null || access.viewPeriods.some((period) => teamMembershipOverlaps(period, { start: shift.date, end: shift.date }))).map(serialShift),
    drafts: drafts.slice(0, 10).map((draft) => ({ id: draft.id, name: draft.name, status: draft.status, todayAdjustment: !!(draft.settingsSnapshot as { todayAdjustment?: unknown }).todayAdjustment, version: draft.version, startDate: draft.startDate, endDate: draft.endDate, configVersion: draft.configVersion, source: (draft.settingsSnapshot as { source?: { kind?: string } }).source?.kind === 'published' ? 'published' as const : 'cycles' as const, revisions: (draft.settingsSnapshot as unknown as { revisions: TeamPlanningRevision[] }).revisions, shifts: draft.shifts.map(serialShift) })),
    members: people.map((person) => ({ id: person.id, name: userName(person) })), assignments, skills, start, end };
}

/** Une fenêtre publiée vide est un repos planifié ; l'absence de fenêtre reste inconnue.
 * L'empreinte conserve l'identité des sources sans exposer les demandes privées au pointage.
 */
export async function expectedAttendanceForDay(input: { organizationId: string; teamId: string; userId: string; workDate: string }, tx: Tx = db) {
  if (!isValidISODate(input.workDate)) throw new TeamPlanningError('invalid_date', 'Date de service invalide.');
  const window = await tx.teamPlanningDraft.findFirst({ where: { organizationId: input.organizationId, teamId: input.teamId, status: 'PUBLISHED', startDate: { lte: input.workDate }, endDate: { gte: input.workDate } }, select: expectedWindowSource, orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }] });
  if (!window) return calculateExpectedAttendance({ ...input, window, shifts: [], requests: [] });
  const shifts = await tx.teamShift.findMany({ where: { organizationId: input.organizationId, teamId: input.teamId, userId: input.userId, date: input.workDate, active: true, draft: { organizationId: input.organizationId, teamId: input.teamId, status: 'PUBLISHED' } },
    select: { id: true, version: true, draft: { select: expectedWindowSource }, date: true, slotCode: true, positionCode: true,
      startMinute: true, endMinute: true, endDayOffset: true, breakMinutes: true, plannedBreaks: true, timeZone: true, startsAt: true, endsAt: true, requiredSkillIds: true },
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }] });
  const requests = await tx.leaveRequest.findMany({ where: { organizationId: input.organizationId, userId: input.userId, startDate: { lte: addDays(input.workDate, 1) }, endDate: { gte: input.workDate }, status: { in: ['APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] } },
    select: { id: true, version: true, status: true, startDate: true, endDate: true, startPart: true, endPart: true }, orderBy: { id: 'asc' } });
  return calculateExpectedAttendance({ ...input, window, shifts, requests });
}

/** Impact marginal d'une absence : seuls les postes réellement aggravés apparaissent. */
export async function simulatePublishedAbsenceImpact(input: { organizationId: string; userId: string; startDate: string; endDate: string; startPart: DayPart; endPart: DayPart; excludeRequestId?: string }, tx: Tx = db) {
  if (!isValidISODate(input.startDate) || !isValidISODate(input.endDate) || input.endDate < input.startDate) throw new TeamPlanningError('invalid_range', 'La période de l’absence est invalide.');
  const user = await tx.user.findFirst({ where: { id: input.userId, organizationId: input.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true, organizationId: true, timezone: true } });
  if (!user) throw notFound('Collaborateur');
  const proposal = { startDate: input.startDate, endDate: input.endDate, startPart: input.startPart, endPart: input.endPart, status: 'PENDING' };
  const targetRows = await tx.teamShift.findMany({ where: { organizationId: input.organizationId, userId: input.userId, active: true, draft: { status: 'PUBLISHED' }, date: { gte: addDays(input.startDate, -1), lte: input.endDate } }, orderBy: { date: 'asc' } });
  const affected = targetRows.filter((row) => planningShiftAbsence(toPlanningShift(row), [proposal]) !== null);
  const alerts: Array<{ level: 'block' | 'warn'; code: 'planning_position'; message: string }> = [];
  // Une demande longue est découpée par dates effectivement planifiées, sans horizon arbitraire.
  for (const teamId of new Set(affected.map((shift) => shift.teamId))) {
    for (const date of new Set(affected.filter((shift) => shift.teamId === teamId).map((shift) => shift.date))) {
      const window = await tx.teamPlanningDraft.findFirst({ where: { organizationId: input.organizationId, teamId, status: 'PUBLISHED', startDate: { lte: date }, endDate: { gte: date } }, select: { settingsSnapshot: true }, orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }] });
      if (!window) continue;
      const snapshot = window.settingsSnapshot as unknown as { revisions: TeamPlanningRevision[] };
      const settings = planningSettingsAt(snapshot.revisions, date);
      const [context, shifts] = await Promise.all([
        loadPlanningContext(tx, user, teamId, date, date),
        tx.teamShift.findMany({ where: { organizationId: input.organizationId, teamId, date, active: true, draft: { status: 'PUBLISHED' } }, orderBy: { id: 'asc' } }),
      ]);
      const members = context.members.map((member) => ({ ...member, requests: context.people.find((person) => person.id === member.id)!.leaveRequests.filter((request) => request.id !== input.excludeRequestId) }));
      const common = { teamId, start: date, end: date, settings, shifts: shifts.map(toPlanningShift), neighbouringShifts: context.neighbouringShifts };
      const before = simulateTeamPlanning({ ...common, members });
      const after = simulateTeamPlanning({ ...common, members: members.map((member) => member.id === input.userId ? { ...member, requests: [...member.requests, { ...proposal, id: 'planning-simulation', version: 0 }] } : member) });
      const affectedKeys = new Set(affected.filter((shift) => shift.teamId === teamId && shift.date === date).map((shift) => `${shift.slotCode}:${shift.positionCode}`));
      for (const coverage of after.coverage) {
        if (!affectedKeys.has(`${coverage.slotCode}:${coverage.positionCode}`) || !coverage.below) continue;
        const previous = before.coverage.find((row) => row.slotCode === coverage.slotCode && row.positionCode === coverage.positionCode && row.coverageId === coverage.coverageId);
        if (!previous || coverage.available >= previous.available) continue;
        const position = settings.positions.find((position) => position.code === coverage.positionCode)!;
        const slot = settings.slots.find((slot) => slot.code === coverage.slotCode)!;
        alerts.push({ level: settings.coverageMode === 'BLOCK' ? 'block' : 'warn', code: 'planning_position',
          message: `Planning publié du ${date} · ${position.label}, ${slot.label} : cette absence laisse ${coverage.available} personne${coverage.available > 1 ? 's' : ''} disponible${coverage.available > 1 ? 's' : ''} pour ${coverage.required} requise${coverage.required > 1 ? 's' : ''}.` });
      }
    }
  }
  return alerts;
}

/** Read model reused by the equity view; rights and organization are rechecked. */
export async function getTeamPlanningEquityContext(actor: Actor, teamId: string, start: string, end: string) {
  await requirePlanningTeam(actor, teamId, 'manage');
  const [context, config] = await Promise.all([loadPlanningContext(db, actor, teamId, start, end), revisionsFor(db, actor, teamId)]);
  return { members: context.members, assignments: context.assignments, revisions: config.revisions };
}
