import { createHash } from 'node:crypto';
import { Prisma } from '@/generated/prisma/client';
import type { SafeUser } from '@/server/auth';
import { db } from '@/server/db';
import { formatTimeOfDay } from '@/lib/time-of-day';
import { parseShiftHandoverContent, validateHandoverDate, type ShiftHandoverContent } from '@/server/domain/shift-handovers';
import { requirePlanningTeam, listPlanningTeams } from './team-planning';
import { getFeatureState, requireFeatureEnabled, lockFeatureConfiguration } from './feature-configuration';
import { audit } from './audit';
import { notify } from './notify';
import { withSerializable } from './transactions';
import { DomainError, conflict, forbidden, notFound } from './errors';
import { lockTeamOperations } from './team-operations-lock';
import { userBelongsToTeamWhere } from './team-scope';

type Actor = Pick<SafeUser, 'id' | 'organizationId' | 'timezone'>;
type Tx = Prisma.TransactionClient;
const contentOf = (row: ShiftHandoverContent): ShiftHandoverContent => ({ title: row.title, instructions: row.instructions, incidents: row.incidents, followUp: row.followUp });
export const handoverContentDigest = (row: ShiftHandoverContent & { slotCode?: string | null; slotLabel?: string | null }) => createHash('sha256').update(JSON.stringify({ ...contentOf(row), slotCode: row.slotCode ?? null, slotLabel: row.slotLabel ?? null })).digest('hex');
function parseContent(input: unknown) { try { return parseShiftHandoverContent(input); } catch (error) { throw new DomainError('invalid_handover', error instanceof Error ? error.message : 'Relève invalide.'); } }
function parseDate(value: unknown) { try { validateHandoverDate(value); return value; } catch { throw new DomainError('invalid_handover_date', 'Choisissez une journée de relève valide.'); } }
function version(value: number) { if (!Number.isSafeInteger(value) || value < 1) throw conflict('stale_handover', 'Rechargez la relève avant de continuer.'); }

/** Décision D3 : le cahier de relève est réservé à l'équipe. Lisent : un
 * responsable de l'équipe, une personne rattachée à l'équipe à la date de la
 * relève, une personne qui a un service publié ce jour-là dans l'équipe.
 * Le droit calendar.view.all seul ne suffit plus. Lecture confirmée et
 * destinataires d'une publication passent par cette même garde. */
async function requireRead(actor: Actor, teamId: string, date: string, tx: Tx) {
  const access = await requirePlanningTeam(actor, teamId, 'view', tx);
  if (access.canManage) return access;
  const member = await tx.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, ...userBelongsToTeamWhere(teamId, { start: date, end: date }) }, select: { id: true } });
  if (member) return access;
  const own = await tx.teamShift.findFirst({ where: { organizationId: actor.organizationId, teamId, userId: actor.id, date, active: true, draft: { status: 'PUBLISHED' } }, select: { id: true } });
  if (!own) throw forbidden('Le cahier de relève est réservé à l’équipe : responsables, personnes rattachées à cette date et personnes en service ce jour-là.');
  return access;
}

export async function getShiftHandoverWorkspace(actor: Actor, teamId: string, date: string) {
  parseDate(date);
  const access = await requireRead(actor, teamId, date, db);
  const [features, rows, shifts] = await Promise.all([
    getFeatureState(actor.organizationId, { teamId }),
    db.shiftHandover.findMany({ where: { organizationId: actor.organizationId, teamId, workDate: date,
      ...(!access.canManage ? { revisions: { some: { withdrawnAt: null } } } : {}) },
      include: {
        revisions: {
          // Une version retirée n'est plus servie qu'aux responsables (constat G9).
          where: access.canManage ? {} : { withdrawnAt: null },
          orderBy: { version: 'desc' },
          include: { reads: { select: { userId: true, readAt: true, user: { select: { organizationId: true, firstName: true, lastName: true, displayName: true } } } } },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: 100 }),
    access.canManage ? db.teamShift.findMany({ where: { organizationId: actor.organizationId, teamId, date, active: true, draft: { status: 'PUBLISHED' } },
      select: { slotCode: true, startMinute: true, endMinute: true, endDayOffset: true }, orderBy: { startMinute: 'asc' } }) : [],
  ]);
  return { team: { id: access.team.id, name: access.team.name }, canManage: access.canManage, enabled: features.enabled.shift_handovers, date, timeZone: actor.timezone,
    slots: [...new Map(shifts.map((shift) => [shift.slotCode, { code: shift.slotCode, label: `${shift.slotCode} · ${formatTimeOfDay(shift.startMinute)} → ${formatTimeOfDay(shift.endMinute)}${shift.endDayOffset ? ' (+1 j)' : ''}` }])).values()],
    notes: rows.map((row) => ({ id: row.id, version: row.version, workDate: row.workDate, slotCode: row.slotCode, slotLabel: row.slotLabel,
      draft: access.canManage ? contentOf(row) : null,
      unpublished: !row.revisions[0] || row.revisions[0].version !== row.version,
      revisions: row.revisions.map((revision) => ({ id: revision.id, version: revision.version, slotCode: revision.slotCode, slotLabel: revision.slotLabel, ...contentOf(revision), digest: handoverContentDigest(revision), publishedAt: revision.publishedAt.toISOString(), withdrawnAt: revision.withdrawnAt?.toISOString() ?? null,
        readAt: revision.reads.find((read) => read.userId === actor.id)?.readAt.toISOString() ?? null,
        readers: access.canManage ? revision.reads.filter((read) => read.user.organizationId === actor.organizationId).map((read) => ({ name: read.user.displayName ?? `${read.user.firstName} ${read.user.lastName}`, readAt: read.readAt.toISOString() })) : [],
      })),
    })),
  };
}

/** Même liste que le planning, sans le raccourci calendar.view.all (D3). La
 * liste n'a pas de date : la garde par date reste dans requireRead. */
export const listShiftHandoverTeams = (actor: Actor) => listPlanningTeams(actor, { calendarViewAll: false });

export async function saveShiftHandover(actor: Actor, teamId: string, input: { id?: string; expectedVersion?: number; workDate: string; slotCode?: string | null; content: unknown }) {
  const content = parseContent(input.content);
  const workDate = parseDate(input.workDate);
  if (input.id) version(input.expectedVersion!);
  return withSerializable(async (tx) => {
    await requireFeatureEnabled(tx, actor.organizationId, 'shift_handovers', { teamId });
    await lockTeamOperations(tx, actor.organizationId, teamId, [actor.id]);
    await requirePlanningTeam(actor, teamId, 'manage', tx);
    let slotCode: string | null = input.slotCode ?? null;
    let slotLabel: string | null = null;
    if (slotCode !== null) {
      if (typeof slotCode !== 'string' || !slotCode || slotCode.length > 80) throw new DomainError('invalid_handover_slot', 'Choisissez un service publié.');
      const shift = await tx.teamShift.findFirst({ where: { organizationId: actor.organizationId, teamId, date: workDate, slotCode, active: true, draft: { status: 'PUBLISHED' } }, orderBy: { id: 'asc' } });
      const original = input.id ? await tx.shiftHandover.findFirst({ where: { id: input.id, organizationId: actor.organizationId, teamId } }) : null;
      if (!shift && original?.slotCode !== slotCode) throw new DomainError('invalid_handover_slot', 'Ce service n’est pas publié pour cette journée. Actualisez la relève.');
      slotLabel = shift ? `${slotCode} · ${formatTimeOfDay(shift.startMinute)} → ${formatTimeOfDay(shift.endMinute)}${shift.endDayOffset ? ' (+1 j)' : ''}` : original!.slotLabel;
      slotCode = original?.slotCode === slotCode ? original.slotCode : slotCode;
    }
    let id = input.id;
    if (id) {
      const row = await tx.shiftHandover.findFirst({ where: { id, organizationId: actor.organizationId, teamId } });
      if (!row) throw notFound('Relève');
      if (row.workDate !== workDate) throw new DomainError('handover_date_fixed', 'La journée d’une relève enregistrée reste inchangée. Créez une autre relève pour une autre journée.');
      const updated = await tx.shiftHandover.updateMany({ where: { id, organizationId: actor.organizationId, teamId, version: input.expectedVersion }, data: { ...content, slotCode, slotLabel, version: { increment: 1 }, status: 'DRAFT' } });
      if (!updated.count) throw conflict('stale_handover', 'Cette relève a changé. Rechargez-la avant de modifier.');
    } else {
      id = (await tx.shiftHandover.create({ data: { organizationId: actor.organizationId, teamId, workDate, slotCode, slotLabel, ...content, createdById: actor.id } })).id;
    }
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'shift_handover.saved', subjectType: 'ShiftHandover', subjectId: id, data: { teamId, workDate, version: input.id ? input.expectedVersion! + 1 : 1 } }, tx);
    return { id };
  });
}

export async function publishShiftHandover(actor: Actor, id: string, expectedVersion: number) {
  version(expectedVersion);
  return withSerializable(async (tx) => {
    await lockFeatureConfiguration(tx, actor.organizationId);
    const row = await tx.shiftHandover.findFirst({ where: { id, organizationId: actor.organizationId } });
    if (!row) throw notFound('Relève');
    await requireFeatureEnabled(tx, actor.organizationId, 'shift_handovers', { teamId: row.teamId });
    await lockTeamOperations(tx, actor.organizationId, row.teamId, [actor.id]);
    await requirePlanningTeam(actor, row.teamId, 'manage', tx);
    if (row.version !== expectedVersion) throw conflict('stale_handover', 'La relève a changé. Relisez la dernière version avant de la publier.');
    const existing = await tx.shiftHandoverRevision.findUnique({ where: { handoverId_version: { handoverId: id, version: expectedVersion } } });
    if (existing) return { id: existing.id, replayed: true };
    const publishedAt = new Date();
    const revision = await tx.shiftHandoverRevision.create({ data: { handoverId: id, version: expectedVersion, slotCode: row.slotCode, slotLabel: row.slotLabel, ...contentOf(row), publishedAt, publishedById: actor.id } });
    await tx.shiftHandover.update({ where: { id }, data: { status: 'PUBLISHED', publishedAt } });
    // Diffusion aux personnes rattachées ce jour-là ou affectées à un service publié.
    // Aucun contenu de consigne ou incident ne sort dans la notification.
    const recipients = await tx.user.findMany({ where: { organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null, OR: [
      userBelongsToTeamWhere(row.teamId, { start: row.workDate, end: row.workDate }),
      { plannedShifts: { some: { organizationId: actor.organizationId, teamId: row.teamId, date: row.workDate, active: true, draft: { status: 'PUBLISHED' } } } },
    ] }, select: { id: true } });
    for (const recipient of recipients) {
      // Même garde que la lecture : ne pas notifier quelqu’un sans accès effectif.
      try { await requireRead({ ...actor, id: recipient.id }, row.teamId, row.workDate, tx); }
      catch (error) { if (error instanceof DomainError && (error.status === 403 || error.status === 404)) continue; throw error; }
      await notify({ organizationId: actor.organizationId, userId: recipient.id, type: 'shift_handover_published', title: 'Une relève d’équipe est à lire', actionUrl: `/releve?teamId=${encodeURIComponent(row.teamId)}&date=${row.workDate}#releve-${id}`, sourceKey: `shift-handover:${revision.id}:${recipient.id}` }, tx);
    }
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'shift_handover.published', subjectType: 'ShiftHandover', subjectId: id, data: { teamId: row.teamId, revisionId: revision.id, version: expectedVersion } }, tx);
    return { id: revision.id, replayed: false };
  });
}

export async function acknowledgeShiftHandover(actor: Actor, revisionId: string, digest: string) {
  return withSerializable(async (tx) => {
    const revision = await tx.shiftHandoverRevision.findFirst({ where: { id: revisionId, handover: { organizationId: actor.organizationId } }, include: { handover: true } });
    if (!revision || revision.withdrawnAt) throw notFound('Version publiée');
    await requireRead(actor, revision.handover.teamId, revision.handover.workDate, tx);
    if (digest !== handoverContentDigest(revision)) throw conflict('unread_handover', 'Relisez le texte de cette version avant de confirmer sa lecture.');
    const recorded = await tx.shiftHandoverRead.createMany({ data: [{ revisionId, userId: actor.id }], skipDuplicates: true });
    if (recorded.count) await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'shift_handover.read', subjectType: 'ShiftHandover', subjectId: revision.handoverId, data: { revisionId, version: revision.version } }, tx);
    return { replayed: !recorded.count };
  });
}

/** Constat G9 : un responsable retire une version publiée (erronée ou trop
 * confidentielle). Elle n'est plus servie à l'équipe ni confirmable ; l'audit
 * garde la trace, sans le texte. Possible même module désactivé. */
export async function withdrawShiftHandoverRevision(actor: Actor, revisionId: string) {
  return withSerializable(async (tx) => {
    const revision = await tx.shiftHandoverRevision.findFirst({ where: { id: revisionId, handover: { organizationId: actor.organizationId } }, include: { handover: { select: { teamId: true } } } });
    if (!revision) throw notFound('Version publiée');
    await lockTeamOperations(tx, actor.organizationId, revision.handover.teamId, [actor.id]);
    await requirePlanningTeam(actor, revision.handover.teamId, 'manage', tx);
    if (revision.withdrawnAt) throw conflict('handover_withdrawn', 'Cette version est déjà retirée.');
    await tx.shiftHandoverRevision.update({ where: { id: revision.id }, data: { withdrawnAt: new Date(), withdrawnById: actor.id } });
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'shift_handover.withdrawn', subjectType: 'ShiftHandover', subjectId: revision.handoverId, data: { teamId: revision.handover.teamId, revisionId: revision.id, version: revision.version } }, tx);
    return { id: revision.id };
  });
}
