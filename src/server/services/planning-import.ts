// Import du planning Excel d'une équipe (reprise initiale) : les personnes et
// leurs absences d'un planning en blocs mensuels (format SAUGE : un bloc par
// mois, le prénom en colonne A, deux colonnes par jour).
//
// Trois temps, tous bornés à l'organisation de l'acteur :
//   - inspectPlanningWorkbook : ce que contient le classeur (feuilles, codes,
//     couleurs) et les choix possibles (types d'absence, équipes) ;
//   - previewPlanningImport : analyse à blanc, rien n'est écrit ;
//   - applyPlanningImport : dans UNE transaction sérialisable, recalcule
//     l'analyse, vérifie qu'elle n'a pas changé depuis l'aperçu, crée les
//     comptes manquants puis les absences, validées et sans décompte de solde
//     (le planning ne dit ni le motif ni le solde : l'administration ajuste les
//     soldes ensuite si besoin).
//
// Les règles de lecture (format, couleurs, codes, rapprochement des noms,
// regroupement en absences) vivent dans le domaine pur planning-import.ts.
// Aucune notification n'est envoyée : une reprise en lot n'a pas à prévenir
// chaque personne de chaque absence. Le journal d'audit et le journal de
// chaque demande gardent la trace de l'import.

import { createHash, randomBytes } from 'node:crypto';
import type { LeaveRequestStatus, Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import type { SessionUser } from '@/server/auth';
import { hashPassword } from '@/server/auth';
import { randomDefaultAvatar } from '@/server/default-avatar';
import { primaryRoleFor, replaceSystemRoleAssignments } from '@/server/acl/system-roles';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { identityMode } from '@/server/identity/config';
import { createSubject } from '@/server/identity/store';
import { isoWeekday } from '@/lib/dates';
import type { ExcelSheet } from '@/server/domain/excel-reconciliation';
import { computeDuration, defaultSchedule, type ScheduleDay } from '@/server/domain/duration';
import {
  PlanningImportError,
  localLoginFor,
  normalizeCode,
  planFingerprintInput,
  planPlanningImport,
  readPlanningGrid,
  type GridIssue,
  type Half,
  type PlanningGrid,
  type PlanningMapping,
  type PlanningPlan,
  type PlannedRequest,
} from '@/server/domain/planning-import';
import { getActivePolicy, getHolidaysFor, getOrganizationHolidays, getScheduleFor } from './context';
import { addRequestEvent } from './leave-requests';
import { nextStatus } from './request-state';
import { audit } from './audit';
import { DomainError } from './errors';
import { HOST_MUTATION_MESSAGE, identityCanMutate } from './identity-admin';

type Tx = Prisma.TransactionClient;
type Client = Tx | typeof db;

/** Statuts qui occupent le calendrier : une absence importée ne les chevauche jamais. */
const OCCUPYING_STATUSES: LeaveRequestStatus[] = ['PENDING', 'APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'];
const LOCAL_LOGIN_VARIANTS = 30;
const PREVIEW_SAMPLE = 60;
const ISSUES_SHOWN = 300;

export const PLANNING_IMPORT_PERMISSIONS = ['user.manage', 'role.manage', 'request.approve.any'] as const;

/** Choix de l'administration, envoyés avec le classeur. */
export interface PlanningImportSettings extends PlanningMapping {
  sheet: number;
  year: number | null;
  teamId: string | null;
}

export interface PlanningColorSummary { color: string; count: number; emptyCount: number; weekendCount: number; suggested: boolean }

export interface PlanningSheetSummary {
  index: number;
  name: string;
  error: string | null;
  year: number | null;
  months: number;
  people: number;
  codes: Array<{ code: string; count: number }>;
  colors: PlanningColorSummary[];
  issues: GridIssue[];
  issueCount: number;
  conditionalFormattingIgnored: boolean;
}

export interface PlanningImportChoices {
  leaveTypes: Array<{ id: string; code: string; label: string; color: string; requiresBalance: boolean }>;
  teams: Array<{ id: string; name: string }>;
  defaultLeaveTypeId: string | null;
  defaultTeamId: string | null;
  /** Code du classeur → type d'absence proposé (codes identiques aux codes des types de Tempo). */
  suggestedCodeTypes: Record<string, string | null>;
}

export interface PlanningWorkbookInspection {
  sheets: PlanningSheetSummary[];
  suggestedSheet: number | null;
  choices: PlanningImportChoices;
}

export interface PlanningPreviewRequest { startDate: string; endDate: string; startPart: string; endPart: string; leaveTypeLabel: string; days: number }

export interface PlanningPreviewPerson {
  key: string;
  name: string;
  rows: number[];
  decision: 'existing' | 'new' | 'ambiguous' | 'unknown' | 'excluded';
  /** Compte existant (son adresse) ou identifiant de connexion du compte à créer. */
  account: string | null;
  accountName: string | null;
  requests: number;
  days: number;
  alreadyInTempo: number;
  tempoOnly: number;
  nonWorkedIgnored: number;
  uncertain: number;
  sample: PlanningPreviewRequest[];
}

export interface PlanningImportPreview {
  sheetName: string;
  year: number | null;
  from: string;
  to: string;
  people: PlanningPreviewPerson[];
  totals: PlanningPlan['totals'] & { days: number };
  issues: GridIssue[];
  issueCount: number;
  fingerprint: string;
  /** Types utilisés qui ont un solde : les absences importées ne le décomptent pas. */
  balanceTypes: string[];
  conditionalFormattingIgnored: boolean;
}

export interface PlanningImportResult {
  applied: boolean;
  createdAccounts: Array<{ name: string; email: string; password: string }>;
  createdRequests: number;
  createdDays: number;
  alreadyInTempo: number;
  skippedPeople: number;
  summary: string;
}

const domainError = (error: unknown): never => {
  if (error instanceof PlanningImportError) throw new DomainError('planning_invalid', error.message, 422);
  throw error;
};

/** Couleurs proposées comme absences : posées sur des cellules vides, ni blanches ni réservées aux week-ends. */
function colorSummaries(grid: PlanningGrid): PlanningColorSummary[] {
  return grid.colors.map((item) => ({
    ...item,
    suggested: item.emptyCount > 0 && item.color !== 'FFFFFF' && item.weekendCount / Math.max(1, item.count) < 0.9,
  }));
}

async function loadChoices(client: Client, organizationId: string): Promise<Omit<PlanningImportChoices, 'suggestedCodeTypes'>> {
  const leaveTypes = await client.leaveType.findMany({
    where: { organizationId, active: true },
    orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
    select: { id: true, code: true, label: true, color: true, requiresBalance: true },
  });
  const teams = await client.team.findMany({
    where: { organizationId, active: true },
    orderBy: { name: 'asc' },
    select: { id: true, name: true },
  });
  return {
    leaveTypes,
    teams,
    defaultLeaveTypeId: (leaveTypes.find((type) => type.code === 'CP') ?? leaveTypes[0])?.id ?? null,
    defaultTeamId: teams.length === 1 ? teams[0].id : null,
  };
}

/**
 * Lit chaque feuille visible ; une feuille qui n'est pas un planning le dit sans
 * bloquer les autres. `year` sert seulement aux mois écrits sans année quand le
 * nom de la feuille n'en porte pas non plus.
 */
export async function inspectPlanningWorkbook(actor: SessionUser, sheets: ExcelSheet[], year: number | null = null): Promise<PlanningWorkbookInspection> {
  const base = await loadChoices(db, actor.organizationId);
  const summaries = sheets.map((sheet, index): PlanningSheetSummary => {
    const empty = { index, name: sheet.name, year: null, months: 0, people: 0, codes: [], colors: [], issues: [], issueCount: 0, conditionalFormattingIgnored: !!sheet.conditionalFormattingIgnored };
    try {
      const grid = readPlanningGrid(sheet, { year });
      return {
        ...empty, error: null, year: grid.year, months: grid.months.length, people: grid.people.length,
        codes: grid.codes, colors: colorSummaries(grid), issues: grid.issues.slice(0, ISSUES_SHOWN), issueCount: grid.issues.length,
      };
    } catch (error) {
      if (error instanceof PlanningImportError) return { ...empty, error: error.message };
      throw error;
    }
  });
  const suggestedSheet = summaries.find((sheet) => !sheet.error && sheet.people > 0)?.index ?? summaries.find((sheet) => !sheet.error)?.index ?? null;
  const typeByCode = new Map(base.leaveTypes.map((type) => [normalizeCode(type.code), type.id]));
  const suggestedCodeTypes: Record<string, string | null> = {};
  for (const sheet of summaries) for (const { code } of sheet.codes) suggestedCodeTypes[code] = typeByCode.get(code) ?? null;
  return { sheets: summaries, suggestedSheet, choices: { ...base, suggestedCodeTypes } };
}

type WorkedContext = { schedule: Map<number, ScheduleDay>; holidays: Set<string>; days: ScheduleDay[] };

function workedContext(days: ScheduleDay[], holidays: Set<string>): WorkedContext {
  return { schedule: new Map(days.map((day) => [day.weekday, day])), holidays, days };
}

function isWorked(context: WorkedContext, date: string, half: Half): boolean {
  if (context.holidays.has(date)) return false;
  const day = context.schedule.get(isoWeekday(date));
  if (!day || !day.working) return false;
  return half === 0 ? day.morningWorking : day.afternoonWorking;
}

interface BuiltPlan {
  grid: PlanningGrid;
  plan: PlanningPlan;
  fingerprint: string;
  /** Jours décomptés par demande, dans l'ordre de `plan.requests`. */
  days: number[];
  leaveTypes: Map<string, { code: string; label: string; requiresBalance: boolean }>;
}

/**
 * Analyse complète, identique pour l'aperçu et l'application. Deux passes du
 * domaine pur : la première identifie les personnes (rythme lundi–vendredi
 * provisoire), la seconde tient compte du rythme et des jours fériés réels de
 * chacune et des identifiants de connexion déjà pris.
 */
async function buildPlan(client: Client, actor: SessionUser, sheet: ExcelSheet, settings: PlanningImportSettings): Promise<BuiltPlan> {
  const organizationId = actor.organizationId;
  let grid: PlanningGrid;
  try { grid = readPlanningGrid(sheet, { year: settings.year }); } catch (error) { return domainError(error); }

  const choices = await loadChoices(client, organizationId);
  const leaveTypes = new Map(choices.leaveTypes.map((type) => [type.id, type]));
  if (!leaveTypes.has(settings.defaultLeaveTypeId)) throw new DomainError('planning_type_invalid', 'Choisissez le type d’absence des cellules colorées parmi les types actifs.', 422);
  for (const typeId of Object.values(settings.codeTypes)) {
    if (typeId !== null && !leaveTypes.has(typeId)) throw new DomainError('planning_type_invalid', 'Un code du planning vise un type d’absence inactif ou inconnu. Rechargez la page puis refaites vos choix.', 422);
  }
  if (settings.teamId !== null && !choices.teams.some((team) => team.id === settings.teamId)) {
    throw new DomainError('planning_team_invalid', 'L’équipe choisie pour les nouveaux comptes n’existe plus. Rechargez la page puis choisissez-la de nouveau.', 422);
  }

  const users = await client.user.findMany({
    where: { organizationId, status: 'ACTIVE', deletedAt: null },
    select: { id: true, email: true, firstName: true, lastName: true, displayName: true },
    take: 5_001,
  });
  if (users.length > 5_000) throw new DomainError('planning_scope_large', 'L’organisation compte plus de 5 000 comptes actifs : cet import n’est pas adapté.', 422);
  const leaves = await client.leaveRequest.findMany({
    where: {
      organizationId,
      userId: { in: users.map((user) => user.id) },
      status: { in: OCCUPYING_STATUSES },
      startDate: { lte: settings.to },
      endDate: { gte: settings.from },
    },
    select: { userId: true, startDate: true, endDate: true, startPart: true, endPart: true },
    take: 50_001,
  });
  if (leaves.length > 50_000) throw new DomainError('planning_scope_large', 'Plus de 50 000 absences existent sur cette période. Réduisez-la avant d’importer.', 422);

  const mapping: PlanningMapping = {
    from: settings.from, to: settings.to, absenceColors: settings.absenceColors, codeTypes: settings.codeTypes,
    defaultLeaveTypeId: settings.defaultLeaveTypeId, createMissing: settings.createMissing, excluded: settings.excluded,
  };
  const orgEmails = new Set(users.map((user) => user.email.toLowerCase()));
  const plan = (takenEmails: ReadonlySet<string>, worked: (key: string, userId: string | null, date: string, half: Half) => boolean) => {
    try { return planPlanningImport({ grid, mapping, users, leaves, takenEmails, worked }); } catch (error) { return domainError(error); }
  };
  const mondayToFriday = workedContext(defaultSchedule(), new Set());
  const first = plan(orgEmails, (_key, _userId, date, half) => isWorked(mondayToFriday, date, half));

  // Identifiants de connexion des comptes à créer : l'adresse est unique dans
  // TOUT Tempo (contrainte de la base). On vérifie donc l'existence des seuls
  // identifiants que l'import pourrait générer, sans rien lire d'autre.
  const variants = new Set<string>();
  const range = { start: settings.from, end: settings.to };
  const contexts = new Map<string, WorkedContext>();
  let newcomers: WorkedContext | null = null;
  for (const person of first.people) {
    if (person.decision.kind === 'new') {
      const base = localLoginFor(person.name, new Set());
      variants.add(base);
      for (let n = 2; n <= LOCAL_LOGIN_VARIANTS; n++) variants.add(base.replace(/@tempo\.local$/, `.${n}@tempo.local`));
      if (!newcomers) {
        try {
          newcomers = workedContext(defaultSchedule(), await getOrganizationHolidays(organizationId, range, client as Tx, { requireYears: true }));
        } catch (error) {
          if (error instanceof DomainError && error.code === 'holiday_calendar_ambiguous') {
            throw new DomainError('planning_holidays_ambiguous', 'Plusieurs calendriers de jours fériés existent : les nouveaux comptes n’en auraient aucun. Créez d’abord ces comptes et rattachez-les à leur site, puis relancez l’import.', 409);
          }
          throw error;
        }
      }
    }
    if (person.decision.kind === 'existing' && !contexts.has(person.decision.userId)) {
      const userId = person.decision.userId;
      contexts.set(userId, workedContext(await getScheduleFor(userId, client as Tx), await getHolidaysFor(userId, range, client as Tx, { requireYears: true })));
    }
  }
  const taken = new Set(orgEmails);
  if (variants.size) {
    const existing = await client.user.findMany({ where: { email: { in: [...variants] } }, select: { email: true } });
    for (const user of existing) taken.add(user.email.toLowerCase());
  }
  const final = plan(taken, (_key, userId, date, half) => {
    const context = userId ? contexts.get(userId) : newcomers;
    return isWorked(context ?? mondayToFriday, date, half);
  });
  for (const person of final.people) {
    // Au-delà des variantes vérifiées, l'unicité de l'adresse ne serait plus garantie.
    if (person.decision.kind === 'new' && !variants.has(person.decision.email)) {
      throw new DomainError('planning_login_exhausted', `Trop de comptes portent déjà l’identifiant de « ${person.name} » : créez ce compte à la main (Administration → Utilisateurs), puis relancez l’analyse.`, 409);
    }
  }

  // Jours décomptés : le moteur de durée de Tempo, avec le rythme et les
  // fériés de la personne. Par construction, une absence importée ne couvre
  // que des demi-journées travaillées absentes et des jours non travaillés.
  const contextByKey = new Map(final.people.map((person) => [person.key,
    person.decision.kind === 'existing' ? contexts.get(person.decision.userId) : newcomers]));
  const days = final.requests.map((request) => {
    const context = contextByKey.get(request.personKey) ?? mondayToFriday;
    const charged = computeDuration({ ...request, schedule: context.days, holidays: context.holidays }).chargedDays;
    if (charged * 2 !== request.halves) throw new Error(`Import du planning : durée incohérente (${charged} j pour ${request.halves} demi-journées).`);
    return charged;
  });
  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ plan: planFingerprintInput(final), teamId: settings.teamId, days }))
    .digest('hex');
  return { grid, plan: final, fingerprint, days, leaveTypes };
}

/** Analyse à blanc : ce que l'import créerait, personne par personne. Rien n'est écrit. */
export async function previewPlanningImport(actor: SessionUser, sheet: ExcelSheet, settings: PlanningImportSettings): Promise<PlanningImportPreview> {
  const { grid, plan, fingerprint, days, leaveTypes } = await buildPlan(db, actor, sheet, settings);
  const users = new Map((await db.user.findMany({
    where: { organizationId: actor.organizationId, id: { in: plan.people.flatMap((person) => person.decision.kind === 'existing' ? [person.decision.userId] : []) } },
    select: { id: true, email: true, firstName: true, lastName: true, displayName: true },
  })).map((user) => [user.id, user]));
  const daysByRequest = new Map(plan.requests.map((request, index) => [request, days[index]]));
  const people = plan.people.map((person): PlanningPreviewPerson => {
    const user = person.decision.kind === 'existing' ? users.get(person.decision.userId) : undefined;
    const requestDays = person.requests.map((request) => daysByRequest.get(request) ?? 0);
    return {
      key: person.key,
      name: person.name,
      rows: person.rows.slice(0, 24),
      decision: person.decision.kind,
      account: user?.email ?? (person.decision.kind === 'new' ? person.decision.email : null),
      accountName: user ? (user.displayName || `${user.firstName} ${user.lastName}`.trim()) : null,
      requests: person.requests.length,
      days: requestDays.reduce((sum, value) => sum + value, 0),
      alreadyInTempo: person.alreadyInTempo,
      tempoOnly: person.tempoOnly,
      nonWorkedIgnored: person.nonWorkedIgnored,
      uncertain: person.uncertain,
      sample: person.requests.slice(0, PREVIEW_SAMPLE).map((request, index) => ({
        startDate: request.startDate, endDate: request.endDate, startPart: request.startPart, endPart: request.endPart,
        leaveTypeLabel: leaveTypes.get(request.leaveTypeId)?.label ?? 'Absence', days: requestDays[index],
      })),
    };
  });
  const usedTypes = new Set(plan.requests.map((request) => request.leaveTypeId));
  return {
    sheetName: sheet.name,
    year: grid.year,
    from: settings.from,
    to: settings.to,
    people,
    totals: { ...plan.totals, days: days.reduce((sum, value) => sum + value, 0) },
    issues: plan.issues.slice(0, ISSUES_SHOWN),
    issueCount: plan.issueCount,
    fingerprint,
    balanceTypes: [...usedTypes].flatMap((id) => leaveTypes.get(id)?.requiresBalance ? [leaveTypes.get(id)!.label] : []),
    conditionalFormattingIgnored: !!sheet.conditionalFormattingIgnored,
  };
}

/**
 * Enregistre l'import : comptes manquants puis absences, dans la transaction
 * reçue (sérialisable). Refuse si l'analyse diffère de l'aperçu validé.
 * Rend les mots de passe provisoires, à montrer une seule fois.
 */
export async function applyPlanningImport(
  actor: SessionUser,
  sheet: ExcelSheet,
  settings: PlanningImportSettings,
  input: { fingerprint: string; filename: string; fileHash: string },
  tx: Tx,
): Promise<PlanningImportResult> {
  // Défense en profondeur : l'import crée des comptes avec un rôle et des
  // absences validées pour n'importe qui de l'organisation.
  const permissions = await getFreshEffectivePermissions(actor.id);
  if (!PLANNING_IMPORT_PERMISSIONS.every((permission) => permissions?.has(permission))) {
    throw new DomainError('forbidden', 'Cet import demande les droits de gestion des comptes, des rôles et des absences de toute l’organisation.', 403);
  }
  const organizationId = actor.organizationId;
  const { plan, fingerprint, days, leaveTypes } = await buildPlan(tx, actor, sheet, settings);
  if (fingerprint !== input.fingerprint) {
    throw new DomainError('planning_changed', 'Tempo ou le classeur ont changé depuis l’aperçu. Relancez l’analyse, vérifiez-la, puis enregistrez.', 409);
  }
  const newcomers = plan.people.filter((person) => person.decision.kind === 'new');
  const result: PlanningImportResult = {
    applied: false, createdAccounts: [], createdRequests: 0, createdDays: 0,
    alreadyInTempo: plan.totals.alreadyInTempo, skippedPeople: plan.totals.skipped, summary: '',
  };
  if (!newcomers.length && !plan.requests.length) {
    result.summary = 'Rien à enregistrer : les personnes et les absences de ce planning sont déjà dans Tempo.';
    return result;
  }
  if (newcomers.length && identityMode() === 'shared' && !identityCanMutate()) {
    throw new DomainError('identity_host_only', HOST_MUTATION_MESSAGE, 403);
  }

  const userIdByKey = new Map<string, string>();
  for (const person of plan.people) if (person.decision.kind === 'existing') userIdByKey.set(person.key, person.decision.userId);
  for (const person of newcomers) {
    if (person.decision.kind !== 'new') continue;
    const email = person.decision.email;
    const password = randomBytes(9).toString('base64url');
    let subjectId: string | null = null;
    if (identityMode() === 'shared' && identityCanMutate()) {
      const subject = await createSubject({ email, password }, tx);
      if (subject.kind === 'conflict') {
        throw new DomainError('planning_identity_taken', `L’identifiant ${email} existe déjà dans l’environnement principal. Relancez l’analyse.`, 409);
      }
      subjectId = subject.subject.id;
    }
    const created = await tx.user.create({
      data: {
        organizationId,
        email,
        firstName: person.name,
        lastName: '',
        displayName: person.name,
        role: primaryRoleFor(['EMPLOYEE']),
        passwordHash: await hashPassword(password),
        mustChangePassword: true,
        ...randomDefaultAvatar(),
        primaryTeamId: settings.teamId,
        identitySubjectId: subjectId,
        identitySource: subjectId ? 'shared' : 'local',
      },
      select: { id: true },
    });
    await replaceSystemRoleAssignments(tx, { organizationId, userId: created.id, roles: ['EMPLOYEE'] });
    userIdByKey.set(person.key, created.id);
    result.createdAccounts.push({ name: person.name, email, password });
  }

  const job = await tx.importJob.create({
    data: {
      organizationId,
      type: 'absences',
      filename: input.filename.slice(0, 200),
      fileHash: input.fileHash,
      status: 'APPLIED',
      totalRows: plan.totals.people,
      validRows: plan.requests.length,
      warningRows: plan.issueCount,
      invalidRows: plan.totals.skipped,
      createdById: actor.id,
      completedAt: new Date(),
    },
    select: { id: true },
  });
  if (plan.issues.length) {
    await tx.importRowIssue.createMany({
      data: plan.issues.slice(0, 500).map((issue) => ({
        importJobId: job.id, rowNumber: issue.row, severity: 'warning', code: issue.code, message: issue.message.slice(0, 500),
      })),
    });
  }

  const approved = nextStatus(nextStatus('DRAFT', 'submit'), 'approve');
  const policies = new Map<string, string | null>();
  const now = new Date();
  for (const [index, request] of plan.requests.entries()) {
    const userId = userIdByKey.get(request.personKey);
    if (!userId) throw new Error('Import du planning : personne sans compte.');
    const policyKey = `${request.leaveTypeId}:${request.startDate}`;
    if (!policies.has(policyKey)) policies.set(policyKey, (await getActivePolicy(request.leaveTypeId, tx, request.startDate))?.id ?? null);
    const created = await tx.leaveRequest.create({
      data: {
        organizationId,
        userId,
        leaveTypeId: request.leaveTypeId,
        policyId: policies.get(policyKey) ?? null,
        startDate: request.startDate,
        endDate: request.endDate,
        startPart: request.startPart,
        endPart: request.endPart,
        chargedQuantity: days[index],
        status: approved,
        publicComment: 'Repris du planning Excel',
        submittedAt: now,
        decidedAt: now,
      },
      select: { id: true },
    });
    await addRequestEvent(tx, created.id, 'imported_from_planning', actor.id, {
      importJobId: job.id,
      leaveTypeCode: leaveTypes.get(request.leaveTypeId)?.code ?? null,
      chargedDays: days[index],
      debitsBalance: false,
    });
    result.createdRequests++;
    result.createdDays += days[index];
  }

  await audit({
    organizationId,
    actorId: actor.id,
    action: 'planning.import_apply',
    subjectType: 'import_job',
    subjectId: job.id,
    data: {
      filename: input.filename.slice(0, 200), fileHash: input.fileHash, sheet: sheet.name.slice(0, 100),
      from: settings.from, to: settings.to, accounts: result.createdAccounts.length, requests: result.createdRequests,
      days: result.createdDays, alreadyInTempo: plan.totals.alreadyInTempo, skippedPeople: plan.totals.skipped, issues: plan.issueCount,
    },
  }, tx);

  result.applied = true;
  const parts = [
    `${result.createdRequests} absence(s) enregistrée(s) (${String(result.createdDays).replace('.', ',')} jour(s))`,
    result.createdAccounts.length ? `${result.createdAccounts.length} compte(s) créé(s)` : null,
    plan.totals.alreadyInTempo ? `${plan.totals.alreadyInTempo} demi-journée(s) déjà dans Tempo` : null,
    plan.totals.skipped ? `${plan.totals.skipped} personne(s) écartée(s)` : null,
  ].filter(Boolean);
  result.summary = `${parts.join(', ')}.`;
  return result;
}

export type { PlannedRequest };
