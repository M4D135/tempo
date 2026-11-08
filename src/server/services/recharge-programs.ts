// Orchestration des programmes de recharge : résolution des bénéficiaires à la
// DATE D'OCCURRENCE, écritures idempotentes au grand livre via postTransaction,
// verrou d'exécution par occurrence (RechargeRun), versions et états OFF/ON.
//
// Invariants :
// - toute mutation naît d'un acteur authentifié ; le tenant (organizationId) est
//   celui de l'acteur, jamais une donnée du client ; les relations (type, équipe,
//   personnes) sont validées côté serveur, dans la transaction, avec permissions
//   fraîches — une référence d'un autre tenant ne peut jamais être persistée ;
// - aucune écriture de solde hors postTransaction (granularité/signe validés) ;
// - idempotence double : RechargeRun unique (programme, occurrence) + sourceKey
//   unique (programme, occurrence, bénéficiaire) → ni doublon ni re-crédit ;
// - atomicité par bénéficiaire : chaque écriture est sa propre transaction
//   sérialisable, donc une erreur SQL sur un compte n'avorte ni les autres
//   écritures ni le comptage (pas de transaction PostgreSQL déjà avortée) ;
// - l'occurrence est GELÉE à sa première exécution (bénéficiaires, quantité,
//   version) : un réessai ne re-résout pas le périmètre (pas d'extension
//   implicite à des entrants arrivés après l'occurrence) ; un rattrapage
//   explicite complète seulement les écritures manquantes du même gel ;
// - une activation ou une reprise borne le crédit à sa date d'effet : aucune
//   occurrence antérieure n'est rattrapée implicitement ; un ONCE déjà passé est
//   refusé avec un message qui invite à créer un nouveau programme ;
// - les comptes gelés/verrouillés et les exercices clos sont ignorés, pas forcés ;
//   un exercice en clôture produit DEFERRED, jamais un SKIPPED définitif ;
// - un programme est PAUSED par défaut : rien n'est crédité sans activation, et le
//   minuteur systemd reste installé mais non activé pendant le chantier ;
// - le worker isole chaque programme : un type désactivé, des droits retirés ou
//   une erreur inattendue n'empêchent jamais les autres programmes de créditer.
//   La perte de droits/type suspend le programme fautif avec un audit.

import { createHash } from 'node:crypto';
import { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { addDays, todayISO, isValidISODate } from '@/lib/dates';
import { getCurrentPeriod, periodBoundsForYear, periodYearForDate } from '@/server/domain/period';
import {
  calendarChanges,
  dayClampNote,
  isOccurrenceDate,
  isPastOnce,
  isRechargeRunReplayable,
  nextOccurrence,
  occurrencesBetween,
  rechargeSourceKey,
  type RechargeCadence,
  type RechargeRunStatus,
  type RechargeScope,
  type RechargeSpec,
} from '@/server/domain/recharge-programs';
import { audit } from './audit';
import { ensureAccount, postTransaction } from './balances';
import { DomainError, conflict, forbidden, notFound } from './errors';
import { organizationLeavePeriod } from './leave-period';
import { userBelongsToTeamWhere } from './team-scope';
import { withSerializable } from './transactions';

type Tx = Prisma.TransactionClient;

export const MAX_RECHARGE_BENEFICIARIES = 500;
export const RECHARGE_PREVIEW_VERSION = 1;

const REQUIRED_PERMISSIONS = ['accrual.manage', 'balance.allocate'] as const;

export interface RechargeActor {
  id: string;
  organizationId: string;
}

export interface RechargeDraft {
  name: string;
  /** Motif lisible, visible dans l'historique et repris dans le grand livre. */
  reason?: string | null;
  leaveTypeId: string;
  cadence: RechargeCadence;
  firstDate: string;
  endDate?: string | null;
  dayOfMonth?: number | null;
  monthOfYear?: number | null;
  quantity: number;
  scope: RechargeScope;
  teamId?: string | null;
  userIds?: string[] | null;
}

function toSpec(d: RechargeDraft): RechargeSpec {
  return {
    cadence: d.cadence,
    firstDate: d.firstDate,
    endDate: d.endDate ?? null,
    dayOfMonth: d.dayOfMonth ?? null,
    monthOfYear: d.monthOfYear ?? null,
  };
}

function parseStringArray(value: Prisma.JsonValue | null | undefined): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  return [];
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function normalizeReason(reason: string | null | undefined): string | null {
  const trimmed = reason?.trim();
  return trimmed ? trimmed : null;
}

/** Normalisation canonique du brouillon : ordre stable, champs hors périmètre nuls. */
function normalizeDraft(draft: RechargeDraft) {
  return {
    name: draft.name.trim(),
    reason: normalizeReason(draft.reason),
    leaveTypeId: draft.leaveTypeId,
    cadence: draft.cadence,
    firstDate: draft.firstDate,
    endDate: draft.endDate?.trim() ? draft.endDate : null,
    dayOfMonth: draft.dayOfMonth ?? null,
    monthOfYear: draft.monthOfYear ?? null,
    quantity: draft.quantity,
    scope: draft.scope,
    teamId: draft.scope === 'TEAM' ? draft.teamId ?? null : null,
    userIds: draft.scope === 'USERS' ? uniqueSorted(draft.userIds ?? []) : null,
  };
}

/** JSON canonique (clés triées) : le hash ne dépend pas de l'ordre d'insertion. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

function sha256(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function previewHash(input: {
  kind: 'create' | 'edit' | 'activation' | 'catchup';
  actor: RechargeActor;
  effectiveDate: string;
  programId?: string | null;
  programVersion?: number | null;
  occurrenceDate?: string | null;
  draft?: ReturnType<typeof normalizeDraft> | null;
  snapshot: unknown;
}): string {
  return sha256({
    version: RECHARGE_PREVIEW_VERSION,
    kind: input.kind,
    actorId: input.actor.id,
    organizationId: input.actor.organizationId,
    effectiveDate: input.effectiveDate,
    programId: input.programId ?? null,
    programVersion: input.programVersion ?? null,
    occurrenceDate: input.occurrenceDate ?? null,
    draft: input.draft ?? null,
    snapshot: input.snapshot,
  });
}

function hashMismatch(): DomainError {
  return new DomainError(
    'preview_stale',
    'L’aperçu a changé ou n’a pas été demandé. Relancez l’aperçu, vérifiez les bénéficiaires puis confirmez.',
    409,
  );
}

function previousDay(iso: string): string {
  return addDays(iso, -1);
}

interface ResolvedBeneficiary {
  id: string;
  name: string;
  willCredit: boolean;
  skipReason: string | null;
  /** État de compte observé ; « locked » reste rejouable après clôture échouée. */
  accountState: 'frozen' | 'locked' | 'closed' | null;
}

/**
 * Résout les bénéficiaires à la date d'occurrence et classe les comptes
 * réellement créditables (gel/verrou/clôture pris en compte, pas forcés).
 * L'année du compte vient de la DÉFINITION de période de l'organisation
 * (periodYearForDate), jamais du seul millésime civil de la date.
 *
 * Une clôture PENDING n'est PAS un motif d'exclusion : l'occurrence sera
 * enregistrée DEFERRED avec son périmètre gelé, puis rejouée si la clôture
 * échoue. Une clôture COMPLETED exclut les comptes (exercice clos) et solde
 * l'occurrence sans re-crédit.
 */
async function resolveBeneficiariesTx(
  tx: Tx,
  organizationId: string,
  program: { leaveTypeId: string; scope: string; teamId: string | null; userIds: Prisma.JsonValue | null },
  occurrenceDate: string,
): Promise<{
  beneficiaries: ResolvedBeneficiary[];
  year: number;
  closeoutStatus: string | null;
  inactiveDraftUsers: Array<{ id: string; name: string }>;
}> {
  const periodContext = await organizationLeavePeriod(tx, organizationId);
  const year = periodYearForDate(occurrenceDate, periodContext.config);
  const period = getCurrentPeriod({ leavePeriod: { startMonth: periodContext.config.startMonth, startDay: periodContext.config.startDay } }, occurrenceDate);

  const where: Prisma.UserWhereInput = { organizationId, status: 'ACTIVE', deletedAt: null };
  if (program.scope === 'USERS') {
    const ids = uniqueSorted(parseStringArray(program.userIds));
    if (ids.length === 0) {
      const closeout = await tx.closeoutRun.findUnique({ where: { organizationId_year: { organizationId, year } }, select: { status: true } });
      return { beneficiaries: [], year, closeoutStatus: closeout?.status ?? null, inactiveDraftUsers: [] };
    }
    where.id = { in: ids };
  } else if (program.scope === 'TEAM') {
    if (!program.teamId) {
      const closeout = await tx.closeoutRun.findUnique({ where: { organizationId_year: { organizationId, year } }, select: { status: true } });
      return { beneficiaries: [], year, closeoutStatus: closeout?.status ?? null, inactiveDraftUsers: [] };
    }
    Object.assign(where, userBelongsToTeamWhere(program.teamId, { start: occurrenceDate, end: occurrenceDate }));
  }

  const targets = await tx.user.findMany({
    where,
    select: { id: true, firstName: true, lastName: true, displayName: true },
    orderBy: { id: 'asc' },
  });
  const targetIds = new Set(targets.map((u) => u.id));
  const inactiveDraftUsers = program.scope === 'USERS'
    ? await findUnavailableDraftUsersTx(tx, organizationId, parseStringArray(program.userIds).filter((id) => !targetIds.has(id)))
    : [];

  const [accounts, closeout] = await Promise.all([
    targets.length === 0
      ? Promise.resolve([])
      : tx.leaveBalanceAccount.findMany({
        where: { leaveTypeId: program.leaveTypeId, userId: { in: [...targetIds] }, periodStart: period.periodStart },
        select: { userId: true, frozen: true, locked: true },
      }),
    tx.closeoutRun.findUnique({
      where: { organizationId_year: { organizationId, year } },
      select: { status: true },
    }),
  ]);
  const stateByUser = new Map<string, 'frozen' | 'locked'>();
  for (const a of accounts) {
    if (a.frozen) stateByUser.set(a.userId, 'frozen');
    else if (a.locked) stateByUser.set(a.userId, 'locked');
  }
  const pending = closeout?.status === 'PENDING';
  const closed = closeout?.status === 'COMPLETED';
  const beneficiaries = targets.map((u) => {
    // Pendant une clôture PENDING, le verrou peut être transitoire : on fige
    // la personne pour la rejouer, mais aucun crédit n'est tenté maintenant.
    const state = pending ? null : (stateByUser.get(u.id) ?? (closed ? 'closed' as const : null));
    const skipReason = state === 'frozen'
      ? 'compte gelé'
      : state === 'locked'
        ? 'compte verrouillé'
        : state === 'closed'
          ? 'exercice clôturé'
          : null;
    return {
      id: u.id,
      name: u.displayName ?? `${u.firstName} ${u.lastName}`.trim(),
      willCredit: skipReason === null,
      skipReason,
      accountState: state,
    };
  });
  return { beneficiaries, year, closeoutStatus: closeout?.status ?? null, inactiveDraftUsers };
}

async function findUnavailableDraftUsersTx(
  tx: Tx,
  organizationId: string,
  ids: readonly string[],
): Promise<Array<{ id: string; name: string }>> {
  if (ids.length === 0) return [];
  const users = await tx.user.findMany({
    where: { id: { in: [...ids] }, organizationId },
    select: { id: true, firstName: true, lastName: true, displayName: true, status: true, deletedAt: true },
    orderBy: { id: 'asc' },
  });
  return users.map((u) => ({
    id: u.id,
    name: u.displayName ?? `${u.firstName} ${u.lastName}`.trim(),
    unavailable: u.status !== 'ACTIVE' || u.deletedAt !== null,
  })).filter((u) => u.unavailable).map(({ id, name }) => ({ id, name }));
}

/** Vérifie qu'un type de congé est bien du tenant et toujours actif. */
async function assertActiveLeaveTypeTx(tx: Tx, organizationId: string, leaveTypeId: string): Promise<void> {
  const type = await tx.leaveType.findFirst({ where: { id: leaveTypeId, organizationId, active: true }, select: { id: true } });
  if (!type) {
    throw new DomainError(
      'inactive_leave_type',
      'Le type de congé de ce programme est inconnu, hors de votre organisation ou inactif.',
      422,
    );
  }
}

/** Validation stricte des relations côté serveur, dans la transaction. */
async function validateRelationsTx(
  tx: Tx,
  organizationId: string,
  draft: RechargeDraft,
  options: { allowInactiveUsers?: boolean } = {},
): Promise<void> {
  await assertActiveLeaveTypeTx(tx, organizationId, draft.leaveTypeId);
  if (draft.scope === 'TEAM') {
    if (!draft.teamId) throw new DomainError('invalid_scope', 'Choisissez une équipe pour ce périmètre.', 422);
    const team = await tx.team.findFirst({ where: { id: draft.teamId, organizationId, active: true }, select: { id: true } });
    if (!team) throw new DomainError('invalid_scope', 'Cette équipe est inconnue, hors de votre organisation ou inactive.', 422);
  }
  if (draft.scope === 'USERS') {
    const ids = uniqueSorted(draft.userIds ?? []);
    if (ids.length === 0) throw new DomainError('invalid_scope', 'Sélectionnez au moins une personne.', 422);
    if (ids.length > MAX_RECHARGE_BENEFICIARIES) {
      throw new DomainError('invalid_scope', `Sélection trop large : ${MAX_RECHARGE_BENEFICIARIES} personnes au maximum.`, 422);
    }
    // Le tenant est vérifié même en édition : les inactifs restent acceptés
    // (l'aperçu les signale), mais un identifiant étranger n'est jamais persisté.
    const found = await tx.user.count({ where: { id: { in: ids }, organizationId } });
    if (found !== ids.length) {
      throw new DomainError('invalid_scope', 'Une personne sélectionnée est inconnue ou hors de votre organisation.', 422);
    }
    if (!options.allowInactiveUsers) {
      const active = await tx.user.count({ where: { id: { in: ids }, organizationId, status: 'ACTIVE', deletedAt: null } });
      if (active !== ids.length) {
        throw new DomainError('invalid_scope', 'Une personne sélectionnée est inactive ou supprimée.', 422);
      }
    }
  }
}

function validateDraft(draft: RechargeDraft): void {
  if (!draft.name.trim()) throw new DomainError('invalid_program', 'Donnez un nom au programme.');
  if ((draft.reason ?? '').trim().length > 500) {
    throw new DomainError('invalid_reason', 'Le motif doit rester concis (500 caractères maximum).', 422);
  }
  if (!(draft.quantity > 0) || draft.quantity > 365 || draft.quantity * 2 !== Math.round(draft.quantity * 2)) {
    throw new DomainError('invalid_quantity', 'La quantité doit être comprise entre 0,5 et 365 jours, par pas de 0,5.');
  }
  if (!isValidISODate(draft.firstDate)) throw new DomainError('invalid_date', 'Date de première attribution invalide (AAAA-MM-JJ).');
  if (draft.endDate) {
    if (!isValidISODate(draft.endDate)) throw new DomainError('invalid_date', 'Date de fin invalide (AAAA-MM-JJ).');
    if (draft.endDate < draft.firstDate) throw new DomainError('invalid_date', 'La date de fin doit suivre la date de première attribution.');
  }
  if (draft.cadence === 'MONTHLY') {
    const day = draft.dayOfMonth ?? Number(draft.firstDate.slice(8, 10));
    if (!Number.isInteger(day) || day < 1 || day > 31) {
      throw new DomainError('invalid_cadence', 'Le jour du mois doit être compris entre 1 et 31.', 422);
    }
  }
  if (draft.cadence === 'YEARLY') {
    const month = draft.monthOfYear ?? Number(draft.firstDate.slice(5, 7));
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      throw new DomainError('invalid_cadence', 'Le mois annuel doit être compris entre 1 et 12.', 422);
    }
  }
  if (!['ONCE', 'MONTHLY', 'YEARLY'].includes(draft.cadence)) {
    throw new DomainError('invalid_cadence', 'Choisissez une cadence : ponctuelle, mensuelle ou annuelle.', 422);
  }
  if (!['ALL_ACTIVE', 'TEAM', 'USERS'].includes(draft.scope)) {
    throw new DomainError('invalid_scope', 'Choisissez un périmètre : toute l’organisation, une équipe ou des personnes.', 422);
  }
  if (draft.scope === 'USERS' && (draft.userIds?.length ?? 0) > MAX_RECHARGE_BENEFICIARIES) {
    throw new DomainError('invalid_scope', `Sélection trop large : ${MAX_RECHARGE_BENEFICIARIES} personnes au maximum.`, 422);
  }
}

async function assertActorRightsTx(tx: Tx, actor: RechargeActor): Promise<void> {
  const fresh = await tx.user.findFirst({
    where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null },
    select: { id: true },
  });
  if (!fresh) throw forbidden('Ce compte ne peut plus administrer cette organisation.');
  const permissions = await getFreshEffectivePermissions(actor.id, tx);
  if (!permissions || REQUIRED_PERMISSIONS.some((permission) => !permissions.has(permission))) {
    throw forbidden('Les programmes de recharge demandent les droits « Gérer l’acquisition des droits » et « Allouer des jours ».');
  }
}

async function hasProgramRightsTx(tx: Tx, program: { organizationId: string; activatedById: string | null; createdById: string | null }): Promise<boolean> {
  const actorId = program.activatedById ?? program.createdById;
  if (!actorId) return false;
  const user = await tx.user.findFirst({
    where: { id: actorId, organizationId: program.organizationId, status: 'ACTIVE', deletedAt: null },
    select: { id: true },
  });
  if (!user) return false;
  const permissions = await getFreshEffectivePermissions(actorId, tx);
  return !!permissions && REQUIRED_PERMISSIONS.every((permission) => permissions.has(permission));
}

interface ProgramRow {
  id: string;
  organizationId: string;
  version: number;
  leaveTypeId: string;
  scope: string;
  teamId: string | null;
  userIds: Prisma.JsonValue | null;
  quantity: Prisma.Decimal;
  name: string;
  cadence: string;
  firstDate: string;
  endDate: string | null;
  dayOfMonth: number | null;
  monthOfYear: number | null;
  status: string;
  reason: string | null;
  activationEffectiveDate: string | null;
  activatedById: string | null;
  createdById: string | null;
}

const PROGRAM_SELECT = {
  id: true,
  organizationId: true,
  version: true,
  leaveTypeId: true,
  scope: true,
  teamId: true,
  userIds: true,
  quantity: true,
  name: true,
  cadence: true,
  firstDate: true,
  endDate: true,
  dayOfMonth: true,
  monthOfYear: true,
  status: true,
  reason: true,
  activationEffectiveDate: true,
  activatedById: true,
  createdById: true,
} satisfies Prisma.RechargeProgramSelect;

function specOf(p: Pick<ProgramRow, 'cadence' | 'firstDate' | 'endDate' | 'dayOfMonth' | 'monthOfYear'>): RechargeSpec {
  return {
    cadence: p.cadence as RechargeCadence,
    firstDate: p.firstDate,
    endDate: p.endDate,
    dayOfMonth: p.dayOfMonth,
    monthOfYear: p.monthOfYear,
  };
}

function programData(draft: RechargeDraft) {
  const normalized = normalizeDraft(draft);
  return {
    name: normalized.name,
    reason: normalized.reason,
    leaveTypeId: normalized.leaveTypeId,
    cadence: normalized.cadence,
    firstDate: normalized.firstDate,
    endDate: normalized.endDate,
    dayOfMonth: normalized.dayOfMonth,
    monthOfYear: normalized.monthOfYear,
    quantity: normalized.quantity,
    scope: normalized.scope,
    teamId: normalized.teamId,
    userIds: normalized.scope === 'USERS' ? normalized.userIds ?? [] : Prisma.DbNull,
  };
}

export interface RechargePreview {
  occurrences: string[];
  clampNotes: string[];
  beneficiaryCount: number;
  creditableCount: number;
  /** Quantité promise par personne et par occurrence (jours). */
  quantity: number;
  ignored: Array<{ name: string; reason: string }>;
  monthlyAccrualWarning: boolean;
  closeoutPending: boolean;
  activationEffectiveDate: string;
  skippedPast: number;
  pastOccurrences: string[];
  activationBlocked: { code: string; message: string } | null;
  /** Hash SHA-256 de l'aperçu serveur. Obligatoire pour confirmer la mutation. */
  hash: string;
}

export interface RechargeEditPreview extends RechargePreview {
  version: number;
  hasRuns: boolean;
  calendarLocked: boolean;
  calendarChanges: string[];
}

export interface RechargeActivationPreview {
  programId: string;
  programName: string;
  version: number;
  status: string;
  alreadyActive: boolean;
  activationEffectiveDate: string;
  occurrences: string[];
  skippedPast: number;
  pastOccurrences: string[];
  beneficiaryCount: number;
  creditableCount: number;
  /** Quantité promise par personne et par occurrence (jours). */
  quantity: number;
  ignored: Array<{ name: string; reason: string }>;
  closeoutPending: boolean;
  activationBlocked: { code: string; message: string } | null;
  hash: string | null;
}

export interface RechargeCatchUpPreview {
  programId: string;
  programName: string;
  occurrenceDate: string;
  runStatus: string;
  programVersion: number;
  quantity: number;
  leaveTypeId: string;
  accountYear: number;
  totalTargets: number;
  alreadyPosted: number;
  /** Bénéficiaires réellement créditables (alias historique de `creditable`). */
  missing: Array<{ id: string; name: string }>;
  creditable: Array<{ id: string; name: string }>;
  ignored: Array<{ id: string; name: string; reason: string }>;
  hash: string | null;
}

interface CatchUpPlan {
  leaveTypeId: string;
  accountYear: number;
  quantity: number;
  closeoutStatus: string | null;
  creditable: Array<{ id: string; name: string }>;
  ignored: Array<{ id: string; name: string; reason: string }>;
  hash: string | null;
}

interface PreviewContext {
  actor: RechargeActor;
  draft: RechargeDraft;
  spec: RechargeSpec;
  effectiveDate: string;
  occurrences: string[];
  horizon: string;
  firstOccurrence: string | null;
  pastOccurrences: string[];
  pastOccurrenceCount: number;
  activationBlocked: { code: string; message: string } | null;
  beneficiaries: ResolvedBeneficiary[];
  inactiveDraftUsers: Array<{ id: string; name: string }>;
  closeoutStatus: string | null;
  monthlyAccrualWarning: boolean;
}

async function computePreviewContextTx(
  tx: Tx,
  actor: RechargeActor,
  draft: RechargeDraft,
  options: { effectiveDate?: string; allowInactiveUsers?: boolean } = {},
): Promise<PreviewContext> {
  const period = await organizationLeavePeriod(tx, actor.organizationId);
  const effectiveDate = options.effectiveDate ?? todayISO(period.timezone);
  const spec = toSpec(draft);
  const horizon = addDays(effectiveDate, 400);
  const occurrences = occurrencesBetween(spec, effectiveDate, horizon).slice(0, 36);
  const next = nextOccurrence(spec, effectiveDate);
  const firstOccurrence = next ?? spec.firstDate;
  const allPastOccurrences = occurrencesBetween(spec, spec.firstDate, previousDay(effectiveDate));
  const pastOccurrences = allPastOccurrences.slice(-6);

  let activationBlocked: { code: string; message: string } | null = null;
  if (isPastOnce(spec, effectiveDate)) {
    activationBlocked = {
      code: 'once_past',
      message: 'Cette recharge ponctuelle est déjà passée : elle ne sera pas créditée. Créez un nouveau programme avec une date à venir.',
    };
  } else if (next === null) {
    activationBlocked = {
      code: 'no_future_occurrence',
      message: 'Aucune occurrence à venir dans les bornes de ce programme. Vérifiez la date de fin ou créez un nouveau programme.',
    };
  }

  const resolved = await resolveBeneficiariesTx(tx, actor.organizationId, {
    leaveTypeId: draft.leaveTypeId,
    scope: draft.scope,
    teamId: draft.teamId ?? null,
    userIds: draft.userIds ? draft.userIds : null,
  }, firstOccurrence);

  const inactiveDraftUsers = options.allowInactiveUsers
    ? resolved.inactiveDraftUsers
    : await findUnavailableDraftUsersTx(tx, actor.organizationId, draft.scope === 'USERS' ? draft.userIds ?? [] : []);

  const monthlyAccrualWarning = (await tx.leavePolicy.findFirst({
    where: { active: true, accrualRate: { not: null }, leaveType: { id: draft.leaveTypeId, organizationId: actor.organizationId } },
    select: { id: true },
  })) !== null;

  return {
    actor,
    draft,
    spec,
    effectiveDate,
    occurrences,
    horizon,
    firstOccurrence: next,
    pastOccurrences,
    pastOccurrenceCount: allPastOccurrences.length,
    activationBlocked,
    beneficiaries: resolved.beneficiaries,
    inactiveDraftUsers,
    closeoutStatus: resolved.closeoutStatus,
    monthlyAccrualWarning,
  };
}

function previewFromContext(context: PreviewContext, hash: string): RechargePreview {
  const ignored = [
    ...context.beneficiaries.filter((b) => !b.willCredit).map((b) => ({ name: b.name, reason: b.skipReason ?? 'ignoré' })),
    ...context.inactiveDraftUsers.map((u) => ({ name: u.name, reason: 'personne inactive ou supprimée' })),
  ].sort((a, b) => a.name.localeCompare(b.name) || a.reason.localeCompare(b.reason));
  return {
    occurrences: context.occurrences,
    clampNotes: context.spec.cadence === 'ONCE' ? [] : (() => {
      const notes: string[] = [];
      for (const occ of context.occurrences) {
        const note = dayClampNote(context.spec, Number(occ.slice(0, 4)), Number(occ.slice(5, 7)));
        if (note && !notes.includes(note)) notes.push(note);
      }
      return notes;
    })(),
    beneficiaryCount: context.beneficiaries.length,
    creditableCount: context.beneficiaries.filter((b) => b.willCredit).length,
    quantity: context.draft.quantity,
    ignored,
    monthlyAccrualWarning: context.monthlyAccrualWarning,
    closeoutPending: context.closeoutStatus === 'PENDING',
    activationEffectiveDate: context.effectiveDate,
    skippedPast: context.pastOccurrenceCount,
    pastOccurrences: context.pastOccurrences,
    activationBlocked: context.activationBlocked,
    hash,
  };
}

function previewSnapshot(context: PreviewContext) {
  return {
    occurrences: context.occurrences,
    firstOccurrence: context.firstOccurrence,
    pastOccurrences: context.pastOccurrences,
    pastOccurrenceCount: context.pastOccurrenceCount,
    activationBlocked: context.activationBlocked,
    closeoutStatus: context.closeoutStatus,
    monthlyAccrualWarning: context.monthlyAccrualWarning,
    beneficiaries: context.beneficiaries.map((b) => ({ id: b.id, credit: b.willCredit, reason: b.skipReason })),
    inactiveDraftUsers: context.inactiveDraftUsers.map((u) => u.id),
  };
}

/** Aperçu de création : aucune écriture, hash lié à l'acteur et au brouillon. */
export async function previewRechargeProgram(actor: RechargeActor, draft: RechargeDraft): Promise<RechargePreview> {
  validateDraft(draft);
  return withSerializable(async (tx) => {
    await assertActorRightsTx(tx, actor);
    await validateRelationsTx(tx, actor.organizationId, draft);
    const context = await computePreviewContextTx(tx, actor, draft);
    const hash = previewHash({
      kind: 'create',
      actor,
      effectiveDate: context.effectiveDate,
      draft: normalizeDraft(draft),
      snapshot: previewSnapshot(context),
    });
    return previewFromContext(context, hash);
  }, { timeout: 30_000 });
}

/** Aperçu d'édition : signale le verrouillage du calendrier après exécution. */
export async function previewRechargeProgramEdit(
  actor: RechargeActor,
  id: string,
  draft: RechargeDraft,
): Promise<RechargeEditPreview> {
  validateDraft(draft);
  return withSerializable(async (tx) => {
    await assertActorRightsTx(tx, actor);
    const program = await tx.rechargeProgram.findFirst({ where: { id, organizationId: actor.organizationId }, select: PROGRAM_SELECT });
    if (!program) throw notFound('Programme de recharge');
    await validateRelationsTx(tx, actor.organizationId, draft, { allowInactiveUsers: true });
    const context = await computePreviewContextTx(tx, actor, draft, { allowInactiveUsers: true });
    const runCount = await tx.rechargeRun.count({ where: { programId: id } });
    const changes = calendarChanges(specOf(program as unknown as ProgramRow), context.spec);
    const hash = previewHash({
      kind: 'edit',
      actor,
      effectiveDate: context.effectiveDate,
      programId: program.id,
      programVersion: program.version,
      draft: normalizeDraft(draft),
      snapshot: { ...previewSnapshot(context), currentVersion: program.version, runCount },
    });
    return {
      ...previewFromContext(context, hash),
      version: program.version,
      hasRuns: runCount > 0,
      calendarLocked: runCount > 0 && changes.length > 0,
      calendarChanges: changes,
    };
  }, { timeout: 30_000 });
}

export async function previewRechargeActivation(actor: RechargeActor, id: string): Promise<RechargeActivationPreview> {
  return withSerializable(async (tx) => {
    await assertActorRightsTx(tx, actor);
    const program = await tx.rechargeProgram.findFirst({ where: { id, organizationId: actor.organizationId }, select: PROGRAM_SELECT });
    if (!program) throw notFound('Programme de recharge');
    const period = await organizationLeavePeriod(tx, actor.organizationId);
    const today = todayISO(period.timezone);
    const effectiveDate = program.status === 'ACTIVE' ? program.activationEffectiveDate ?? today : today;
    const draft: RechargeDraft = {
      name: program.name,
      reason: program.reason,
      leaveTypeId: program.leaveTypeId,
      cadence: program.cadence as RechargeCadence,
      firstDate: program.firstDate,
      endDate: program.endDate,
      dayOfMonth: program.dayOfMonth,
      monthOfYear: program.monthOfYear,
      quantity: Number(program.quantity),
      scope: program.scope as RechargeScope,
      teamId: program.teamId,
      userIds: parseStringArray(program.userIds),
    };
    await assertActiveLeaveTypeTx(tx, actor.organizationId, program.leaveTypeId);
    await validateRelationsTx(tx, actor.organizationId, draft, { allowInactiveUsers: true });
    const context = await computePreviewContextTx(tx, actor, draft, { effectiveDate, allowInactiveUsers: true });
    const hash = context.activationBlocked
      ? null
      : previewHash({
        kind: 'activation',
        actor,
        effectiveDate,
        programId: program.id,
        programVersion: program.version,
        snapshot: previewSnapshot(context),
      });
    return {
      programId: program.id,
      programName: program.name,
      version: program.version,
      status: program.status,
      alreadyActive: program.status === 'ACTIVE',
      activationEffectiveDate: effectiveDate,
      occurrences: context.occurrences,
      skippedPast: context.pastOccurrenceCount,
      pastOccurrences: context.pastOccurrences,
      beneficiaryCount: context.beneficiaries.length,
      creditableCount: context.beneficiaries.filter((b) => b.willCredit).length,
      quantity: Number(program.quantity),
      ignored: [
        ...context.beneficiaries.filter((b) => !b.willCredit).map((b) => ({ name: b.name, reason: b.skipReason ?? 'ignoré' })),
        ...context.inactiveDraftUsers.map((u) => ({ name: u.name, reason: 'personne inactive ou supprimée' })),
      ].sort((a, b) => a.name.localeCompare(b.name)),
      closeoutPending: context.closeoutStatus === 'PENDING',
      activationBlocked: context.activationBlocked,
      hash,
    };
  }, { timeout: 30_000 });
}

function ledgerReason(programReason: string | null, occurrenceDate: string, catchUp: boolean): string {
  if (catchUp) return `${programReason ?? 'Recharge'} — rattrapage de l’occurrence du ${occurrenceDate}`;
  return programReason ?? `Recharge du ${occurrenceDate}`;
}

/** Nombre d'écritures réellement posées pour une occurrence (vérité durable). */
async function countPostedTx(tx: Tx, programId: string, occurrenceDate: string): Promise<number> {
  return tx.leaveBalanceTransaction.count({
    where: { sourceKey: { startsWith: `recharge:${programId}:${occurrenceDate}:` } },
  });
}

async function postedBeneficiaryIdsTx(tx: Tx, programId: string, occurrenceDate: string): Promise<Set<string>> {
  const rows = await tx.leaveBalanceTransaction.findMany({
    where: { sourceKey: { startsWith: `recharge:${programId}:${occurrenceDate}:` } },
    select: { sourceKey: true },
  });
  return new Set(rows.map((row) => row.sourceKey!.split(':').pop()!));
}

function isDuplicateKey(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function isFrozenError(error: unknown): boolean {
  return error instanceof DomainError && error.code === 'balance_frozen';
}

function isClosedError(error: unknown): boolean {
  return error instanceof DomainError && error.code === 'period_closed';
}

function isClosingError(error: unknown): boolean {
  return error instanceof DomainError && error.code === 'period_closing';
}

type PostOutcome =
  | 'posted'
  | 'existing'
  | 'frozen'
  | 'locked'
  | 'inactive'
  | 'closed'
  | 'paused'
  | 'revoked'
  | 'inactive_type'
  | 'deferred'
  | 'failed';

/** Écrit un seul bénéficiaire dans SA propre transaction sérialisable. */
async function postOneBeneficiary(input: {
  organizationId: string;
  programId: string;
  leaveTypeId: string;
  occurrenceDate: string;
  userId: string;
  quantity: number;
  year: number;
  reason: string;
  actorId: string | null;
}): Promise<PostOutcome> {
  try {
    return await withSerializable(async (tx) => {
      const sourceKey = rechargeSourceKey(input.programId, input.occurrenceDate, input.userId);
      if (await tx.leaveBalanceTransaction.findUnique({ where: { sourceKey }, select: { id: true } })) return 'existing';
      // Autorisations fraîches DANS la transaction d'écriture : une pause, une
      // désactivation ou une perte de droits survenue après la préparation
      // arrête immédiatement les crédits suivants.
      const program = await tx.rechargeProgram.findFirst({
        where: { id: input.programId, organizationId: input.organizationId },
        select: { status: true, organizationId: true, activatedById: true, createdById: true },
      });
      if (!program || program.status !== 'ACTIVE') return 'paused';
      if (!(await hasProgramRightsTx(tx, program))) return 'revoked';
      const type = await tx.leaveType.findFirst({
        where: { id: input.leaveTypeId, organizationId: input.organizationId, active: true },
        select: { id: true },
      });
      if (!type) return 'inactive_type';
      const eligible = await tx.user.findFirst({
        where: { id: input.userId, organizationId: input.organizationId, status: 'ACTIVE', deletedAt: null },
        select: { id: true },
      });
      if (!eligible) return 'inactive';
      const account = await ensureAccount(tx, input.userId, input.leaveTypeId, input.year);
      if (account.frozen) return 'frozen';
      if (account.locked) return 'locked';
      await postTransaction(tx, {
        accountId: account.id,
        sourceKey,
        type: 'ALLOCATION',
        quantity: input.quantity,
        effectiveDate: input.occurrenceDate,
        reason: input.reason,
        createdById: input.actorId,
      });
      return 'posted';
    }, { timeout: 30_000 });
  } catch (error) {
    if (isDuplicateKey(error)) return 'existing';
    if (isClosingError(error)) return 'deferred';
    if (isFrozenError(error)) return 'frozen';
    if (isClosedError(error)) return 'closed';
    return 'failed';
  }
}

function runStatusOf(input: {
  posted: number;
  failed: number;
  deferred: number;
  locked: number;
  halted: boolean;
  closeoutStatus: string | null;
}): RechargeRunStatus {
  if (input.halted) return input.posted > 0 ? 'PARTIAL' : 'FAILED';
  if (input.deferred > 0) return input.posted > 0 || input.failed > 0 ? 'PARTIAL' : 'DEFERRED';
  if (input.failed > 0) return input.posted > 0 ? 'PARTIAL' : 'FAILED';
  // Un verrou restant après l'échec d'une clôture reste rejouable : il peut
  // être transitoire. Hors clôture, le comportement historique (COMPLETED) est
  // conservé, et un verrou définitif ne fait pas tourner le worker à vide.
  if (input.locked > 0 && input.closeoutStatus === 'FAILED') return input.posted > 0 ? 'PARTIAL' : 'FAILED';
  if (input.posted > 0) return 'POSTED';
  return 'COMPLETED';
}

export interface RechargeOccurrenceOutcome {
  occurrenceDate: string;
  /** Crédits NOUVELLEMENT posés par cet appel (pas le total durable). */
  posted: number;
  skipped: number;
  failed: number;
  status: RechargeRunStatus;
  replayed: boolean;
  terminal?: boolean;
  /** Le programme est en pause ou vient d'être suspendu : arrêter ses occurrences. */
  paused?: boolean;
  deferred?: boolean;
}

interface ExecuteOptions {
  actorId?: string | null;
  catchUp?: boolean;
  /** Empreinte de rattrapage revalidée DANS la transaction qui réclame le run. */
  catchUpHash?: string;
  /** Motif propre à la tentative de rattrapage : audit seulement, jamais le programme. */
  attemptReason?: string | null;
  _retryConflict?: boolean;
}

interface OccurrencePrep {
  abort: null;
  deferred: boolean;
  targets: string[];
  quantity: number;
  year: number;
  frozenSkipped: number;
  version: number;
  reason: string | null;
  leaveTypeId: string;
  closeoutStatus: string | null;
  freshRun: boolean;
}

/**
 * Exécute (ou rejoue) UNE occurrence. Le verrou RechargeRun unique empêche deux
 * workers de créditer deux fois ; l'occurrence est gelée à sa première exécution.
 * En mode auto, seuls PARTIAL/FAILED/DEFERRED/RUNNING sont repris. En mode
 * rattrapage, le gel est conservé et seules les écritures manquantes sont posées.
 */
async function executeOccurrence(
  program: ProgramRow,
  occurrenceDate: string,
  options: ExecuteOptions = {},
): Promise<RechargeOccurrenceOutcome> {
  let prep: Awaited<ReturnType<typeof prepareOccurrence>>;
  try {
    prep = await prepareOccurrence(program, occurrenceDate, options);
  } catch (error) {
    if (isDuplicateKey(error) && !options._retryConflict) {
      return executeOccurrence(program, occurrenceDate, { ...options, _retryConflict: true });
    }
    throw error;
  }

  if (prep.abort === 'paused') {
    return { occurrenceDate, posted: 0, skipped: 0, failed: 0, status: 'SKIPPED', replayed: true, paused: true, terminal: true };
  }
  if (prep.abort === 'window' || prep.abort === 'off_calendar') {
    return { occurrenceDate, posted: 0, skipped: 0, failed: 0, status: 'SKIPPED', replayed: true, terminal: true };
  }
  if (prep.abort === 'terminal') {
    return {
      occurrenceDate,
      posted: 0,
      skipped: 0,
      failed: 0,
      status: prep.run!.status as RechargeRunStatus,
      replayed: true,
      terminal: true,
    };
  }

  if (prep.deferred) {
    if (!prep.freshRun) return { occurrenceDate, posted: 0, skipped: 0, failed: 0, status: 'DEFERRED', replayed: true, deferred: true };
    const run = await db.rechargeRun.findUnique({ where: { programId_occurrenceDate: { programId: program.id, occurrenceDate } } });
    await audit({
      organizationId: program.organizationId,
      actorId: options.actorId ?? null,
      action: 'recharge.defer',
      subjectType: 'recharge_program',
      subjectId: program.id,
      data: {
        occurrenceDate,
        reason: 'closeout_pending',
        version: prep.version,
        quantity: prep.quantity,
        leaveTypeId: prep.leaveTypeId,
        runId: run?.id ?? null,
        ...(options.attemptReason ? { attemptReason: options.attemptReason } : {}),
      },
    });
    return { occurrenceDate, posted: 0, skipped: 0, failed: 0, status: 'DEFERRED', replayed: false, deferred: true };
  }

  let newlyPosted = 0;
  let failed = 0;
  let deferredWrites = 0;
  let skippedWrites = 0;
  let lockedSkipped = 0;
  let halted = false;
  let haltReason: 'paused' | 'revoked' | 'inactive_type' | null = null;
  const reason = ledgerReason(prep.reason, occurrenceDate, options.catchUp === true);
  for (const userId of prep.targets) {
    const result = await postOneBeneficiary({
      organizationId: program.organizationId,
      programId: program.id,
      leaveTypeId: prep.leaveTypeId,
      occurrenceDate,
      userId,
      quantity: prep.quantity,
      year: prep.year,
      reason,
      actorId: options.actorId ?? null,
    });
    if (result === 'posted') newlyPosted++;
    else if (result === 'failed') failed++;
    else if (result === 'deferred') deferredWrites++;
    else if (result === 'locked') { skippedWrites++; lockedSkipped++; }
    else if (result === 'frozen' || result === 'inactive' || result === 'closed') skippedWrites++;
    else if (result === 'paused') { halted = true; haltReason = 'paused'; break; }
    else if (result === 'revoked') { halted = true; haltReason = 'revoked'; failed++; break; }
    else if (result === 'inactive_type') { halted = true; haltReason = 'inactive_type'; failed++; break; }
  }
  if (haltReason === 'revoked' || haltReason === 'inactive_type') {
    await suspendProgram(program, haltReason === 'revoked' ? 'rights_revoked' : 'inactive_leave_type').catch(() => undefined);
  }

  const totalSkipped = prep.frozenSkipped + skippedWrites;
  return withSerializable(async (tx) => {
    const posted = await countPostedTx(tx, program.id, occurrenceDate);
    const status = runStatusOf({
      posted,
      failed,
      deferred: deferredWrites,
      locked: lockedSkipped,
      halted,
      closeoutStatus: prep.closeoutStatus,
    });
    const run = await tx.rechargeRun.findUnique({
      where: { programId_occurrenceDate: { programId: program.id, occurrenceDate } },
    });
    if (!run) throw new DomainError('run_missing', 'L’occurrence a disparu pendant le crédit.', 409);
    await tx.rechargeRun.update({
      where: { id: run.id },
      data: {
        programVersion: prep.version,
        status,
        posted,
        skipped: totalSkipped,
        failed,
        quantity: prep.quantity,
        leaveTypeId: prep.leaveTypeId,
        reason: prep.reason,
        accountYear: prep.year,
        executedAt: new Date(),
        updatedAt: new Date(),
      },
    });

    if (newlyPosted > 0 || halted || failed > 0 || deferredWrites > 0) {
      await audit({
        organizationId: program.organizationId,
        actorId: options.actorId ?? null,
        action: newlyPosted > 0 ? 'recharge.execute' : 'recharge.execute_failed',
        subjectType: 'recharge_program',
        subjectId: program.id,
        data: {
          occurrenceDate,
          posted: newlyPosted,
          total: posted,
          skipped: totalSkipped,
          failed,
          deferred: deferredWrites,
          halted: haltReason,
          version: prep.version,
          leaveTypeId: prep.leaveTypeId,
          reason: prep.reason,
          ...(options.attemptReason ? { attemptReason: options.attemptReason } : {}),
        },
      }, tx);
    }
    return {
      occurrenceDate,
      posted: newlyPosted,
      skipped: totalSkipped,
      failed,
      status,
      replayed: !prep.freshRun,
      paused: haltReason === 'paused',
      deferred: deferredWrites > 0 || status === 'DEFERRED',
    };
  }, { timeout: 30_000 });
}

async function prepareOccurrence(
  program: ProgramRow,
  occurrenceDate: string,
  options: ExecuteOptions,
): Promise<
  | OccurrencePrep
  | { abort: 'paused' }
  | { abort: 'window' }
  | { abort: 'off_calendar' }
  | { abort: 'terminal'; run: { status: string } }
> {
  const prep = await withSerializable(async (tx) => {
    const fresh = await tx.rechargeProgram.findFirst({
      where: { id: program.id, organizationId: program.organizationId },
      select: PROGRAM_SELECT,
    });
    if (!fresh) throw notFound('Programme de recharge');
    if (fresh.status !== 'ACTIVE') return { abort: 'paused' as const };

    if (options.catchUp) {
      if (!options.actorId) throw forbidden('Un acteur authentifié est requis pour le rattrapage.');
      await assertActorRightsTx(tx, { id: options.actorId, organizationId: fresh.organizationId });
    }
    if (!(await hasProgramRightsTx(tx, fresh))) {
      throw new DomainError(
        'rights_revoked',
        'L’acteur qui a activé ce programme ne dispose plus des droits requis. Le programme a été suspendu.',
        403,
      );
    }
    // Revalidation du calendrier et de la date d'effet DANS la transaction de
    // préparation : la liste du worker peut être périmée par une édition, une
    // pause ou une reprise survenue entre sa lecture et cet appel.
    const period = await organizationLeavePeriod(tx, fresh.organizationId);
    const today = todayISO(period.timezone);
    if (occurrenceDate > today) {
      if (options.catchUp) throw new DomainError('invalid_occurrence', 'Impossible de rattraper une occurrence future.', 422);
      return { abort: 'window' as const };
    }
    // La date d'effet borne le traitement AUTOMATIQUE : une occurrence antérieure
    // à la dernière activation n'est jamais créditée d'office. Un rattrapage
    // EXPLICITE, lui, porte sur un run historique déjà existant et rejouable
    // (vérifié plus bas) : la date d'activation ne doit pas l'empêcher, sinon une
    // pause/reprise rendrait les écritures gelées avant la pause irrattrapables.
    if (!options.catchUp && fresh.activationEffectiveDate && occurrenceDate < fresh.activationEffectiveDate) {
      return { abort: 'window' as const };
    }
    if (!isOccurrenceDate(specOf(fresh), occurrenceDate)) {
      if (options.catchUp) {
        throw new DomainError('invalid_occurrence', 'Cette date ne correspond pas à une occurrence du programme.', 422);
      }
      return { abort: 'off_calendar' as const };
    }

    const existing = await tx.rechargeRun.findUnique({
      where: { programId_occurrenceDate: { programId: fresh.id, occurrenceDate } },
    });

    if (options.catchUp) {
      if (!existing) throw new DomainError('run_missing', 'Aucune occurrence exécutée à rattraper pour cette date.', 404);
      if (!isRechargeRunReplayable(existing.status)) {
        throw new DomainError('run_terminal', 'Cette occurrence est déjà soldée : le rattrapage n’est pas nécessaire.', 409);
      }
    } else if (existing && !isRechargeRunReplayable(existing.status)) {
      return { abort: 'terminal' as const, run: existing };
    }

    if (!existing) {
      await assertActiveLeaveTypeTx(tx, fresh.organizationId, fresh.leaveTypeId);
      const resolved = await resolveBeneficiariesTx(tx, fresh.organizationId, fresh, occurrenceDate);
      const deferred = resolved.closeoutStatus === 'PENDING';
      // En clôture PENDING, tout le périmètre observé est gelé : les verrous sont
      // potentiellement transitoires et devront être réévalués après la clôture.
      const beneficiaryIds = deferred
        ? resolved.beneficiaries.map((b) => b.id)
        : resolved.beneficiaries.filter((b) => b.willCredit).map((b) => b.id);
      const skipped = deferred
        ? []
        : resolved.beneficiaries.filter((b) => !b.willCredit).map((b) => b.id);
      await tx.rechargeRun.create({
        data: {
          programId: fresh.id,
          organizationId: fresh.organizationId,
          occurrenceDate,
          programVersion: fresh.version,
          status: deferred ? 'DEFERRED' : 'RUNNING',
          posted: 0,
          skipped: skipped.length,
          failed: 0,
          quantity: Number(fresh.quantity),
          beneficiaryIds,
          skippedIds: skipped,
          leaveTypeId: fresh.leaveTypeId,
          reason: fresh.reason,
          accountYear: resolved.year,
        },
      });
      return {
        abort: null,
        deferred,
        targets: deferred ? [] : beneficiaryIds,
        quantity: Number(fresh.quantity),
        year: resolved.year,
        frozenSkipped: skipped.length,
        version: fresh.version,
        reason: fresh.reason,
        leaveTypeId: fresh.leaveTypeId,
        closeoutStatus: resolved.closeoutStatus,
        freshRun: true,
      };
    }

    // Réessai / rattrapage : périmètre, quantité, type et version restent gelés.
    // Le type et l'année du snapshot priment sur toute édition ultérieure.
    const snapshotType = existing.leaveTypeId ?? fresh.leaveTypeId;
    await assertActiveLeaveTypeTx(tx, fresh.organizationId, snapshotType);
    const resolved = await resolveBeneficiariesTx(
      tx,
      fresh.organizationId,
      { ...fresh, leaveTypeId: snapshotType },
      occurrenceDate,
    );
    const snapshotYear = existing.accountYear ?? resolved.year;
    // Un run créé après la migration porte un instantané d'écriture valide
    // (leaveTypeId renseigné) : son motif figé, Y COMPRIS null, prime. On ne
    // retombe sur le motif courant du programme que pour un ancien run sans
    // instantané (leaveTypeId null), où null n'était pas distinguable d'un
    // simple héritage.
    const hasSnapshot = existing.leaveTypeId != null;
    const snapshotReason = hasSnapshot ? existing.reason : (existing.reason ?? fresh.reason);

    if (options.catchUp) {
      const plan = await computeCatchUpPlanTx(
        tx,
        { id: options.actorId!, organizationId: fresh.organizationId },
        fresh,
        occurrenceDate,
        existing,
      );
      if (!options.catchUpHash || !plan.hash || options.catchUpHash !== plan.hash) throw hashMismatch();
      await tx.rechargeRun.update({
        where: { id: existing.id },
        data: {
          status: 'RUNNING',
          programVersion: existing.programVersion,
          quantity: existing.quantity,
          failed: 0,
          leaveTypeId: snapshotType,
          reason: snapshotReason,
          accountYear: snapshotYear,
          updatedAt: new Date(),
        },
      });
      return {
        abort: null,
        deferred: false,
        targets: plan.creditable.map((u) => u.id),
        quantity: Number(existing.quantity),
        year: snapshotYear,
        frozenSkipped: plan.ignored.length,
        version: existing.programVersion,
        reason: snapshotReason,
        leaveTypeId: snapshotType,
        closeoutStatus: plan.closeoutStatus,
        freshRun: false,
      };
    }

    if (resolved.closeoutStatus === 'PENDING') {
      await tx.rechargeRun.update({ where: { id: existing.id }, data: { status: 'DEFERRED', updatedAt: new Date() } });
      return {
        abort: null,
        deferred: true,
        targets: [] as string[],
        quantity: Number(existing.quantity),
        year: snapshotYear,
        frozenSkipped: 0,
        version: existing.programVersion,
        reason: snapshotReason,
        leaveTypeId: snapshotType,
        closeoutStatus: resolved.closeoutStatus,
        freshRun: false,
      };
    }
    if (resolved.closeoutStatus === 'COMPLETED') {
      const closedRun = await tx.rechargeRun.update({
        where: { id: existing.id },
        data: {
          status: 'COMPLETED',
          leaveTypeId: snapshotType,
          reason: snapshotReason,
          accountYear: snapshotYear,
          updatedAt: new Date(),
        },
      });
      return { abort: 'terminal' as const, run: closedRun };
    }

    const already = await postedBeneficiaryIdsTx(tx, fresh.id, occurrenceDate);
    const targets = parseStringArray(existing.beneficiaryIds).filter((id) => !already.has(id));
    await tx.rechargeRun.update({
      where: { id: existing.id },
      data: {
        status: 'RUNNING',
        programVersion: existing.programVersion,
        quantity: existing.quantity,
        failed: 0,
        leaveTypeId: snapshotType,
        reason: snapshotReason,
        accountYear: snapshotYear,
        updatedAt: new Date(),
      },
    });
    return {
      abort: null,
      deferred: false,
      targets,
      quantity: Number(existing.quantity),
      year: snapshotYear,
      frozenSkipped: parseStringArray(existing.skippedIds).length,
      version: existing.programVersion,
      reason: snapshotReason,
      leaveTypeId: snapshotType,
      closeoutStatus: resolved.closeoutStatus,
      freshRun: false,
    };
  }, { timeout: 30_000 });

  return prep;
}

export interface RechargeRunTotals {
  executed: number;
  posted: number;
  skipped: number;
  failed: number;
  deferred: number;
  programsFailed: number;
}

function emptyTotals(): RechargeRunTotals {
  return { executed: 0, posted: 0, skipped: 0, failed: 0, deferred: 0, programsFailed: 0 };
}

async function suspendProgram(program: ProgramRow, reason: string, detail?: string): Promise<void> {
  await withSerializable(async (tx) => {
    const fresh = await tx.rechargeProgram.findFirst({ where: { id: program.id, organizationId: program.organizationId }, select: { status: true } });
    if (!fresh || fresh.status !== 'ACTIVE') return;
    await tx.rechargeProgram.update({ where: { id: program.id }, data: { status: 'PAUSED' } });
    await audit({
      organizationId: program.organizationId,
      actorId: null,
      action: 'recharge.suspend',
      subjectType: 'recharge_program',
      subjectId: program.id,
      data: { reason, ...(detail ? { detail } : {}) },
    }, tx);
  }, { timeout: 30_000 });
}

/**
 * Travail du worker : exécute toutes les occurrences dues (rattrapage inclus)
 * pour les programmes ACTIFS. Chaque occurrence est préparée, écrite puis soldée
 * dans des transactions séparées ; une pause ou une édition survenue pendant le
 * rattrapage arrête les occurrences suivantes (le programme est relu dans chaque
 * transaction de préparation). Une occurrence antérieure à la date d'effet de la
 * dernière activation/reprise n'est jamais créditée implicitement.
 */
export async function runDueRecharges(nowDate: string, organizationId?: string): Promise<RechargeRunTotals> {
  const programs = await db.rechargeProgram.findMany({
    where: { status: 'ACTIVE', ...(organizationId ? { organizationId } : {}) },
    orderBy: { id: 'asc' },
    select: PROGRAM_SELECT,
  });
  const totals = emptyTotals();
  for (const rawProgram of programs) {
    const program = rawProgram as unknown as ProgramRow;
    try {
      const spec = specOf(program);
      const start = program.activationEffectiveDate && program.activationEffectiveDate > program.firstDate
        ? program.activationEffectiveDate
        : (program.activationEffectiveDate ?? nowDate);
      if (start > nowDate) continue;
      const due = occurrencesBetween(spec, start, nowDate);
      for (const occurrenceDate of due) {
        const outcome = await executeOccurrence(program, occurrenceDate);
        if (outcome.paused) break;
        if (outcome.terminal) continue;
        totals.executed++;
        totals.posted += outcome.posted;
        totals.skipped += outcome.skipped;
        totals.failed += outcome.failed;
        if (outcome.deferred) totals.deferred++;
        if (outcome.paused) break;
      }
    } catch (error) {
      if (error instanceof DomainError && (error.code === 'inactive_leave_type' || error.code === 'rights_revoked')) {
        await suspendProgram(program, error.code).catch(() => undefined);
        totals.programsFailed++;
      } else {
        totals.programsFailed++;
        await audit({
          organizationId: program.organizationId,
          actorId: null,
          action: 'recharge.execute_failed',
          subjectType: 'recharge_program',
          subjectId: program.id,
          data: { code: error instanceof DomainError ? error.code : 'unexpected' },
        }).catch(() => undefined);
      }
    }
  }
  return totals;
}

/** Exécution planifiée : borne « aujourd'hui » par organisation (fuseau local). */
export async function runCurrentRecharges(): Promise<RechargeRunTotals> {
  const organizations = await db.organization.findMany({ select: { id: true, timezone: true }, orderBy: { id: 'asc' } });
  const total = emptyTotals();
  for (const org of organizations) {
    // Une erreur inattendue sur une organisation (base, configuration de
    // période, I/O) ne doit jamais empêcher les autres tenants de créditer.
    try {
      const result = await runDueRecharges(todayISO(org.timezone), org.id);
      total.executed += result.executed;
      total.posted += result.posted;
      total.skipped += result.skipped;
      total.failed += result.failed;
      total.deferred += result.deferred;
      total.programsFailed += result.programsFailed;
    } catch (error) {
      total.programsFailed++;
      await audit({
        organizationId: org.id,
        actorId: null,
        action: 'recharge.execute_failed',
        subjectType: 'organization',
        subjectId: org.id,
        data: { scope: 'organization', code: error instanceof DomainError ? error.code : 'unexpected' },
      }).catch(() => undefined);
    }
  }
  return total;
}

/** Création : l'aperçu hashé est revalidé DANS la transaction d'écriture. */
export async function createRechargeProgram(actor: RechargeActor, draft: RechargeDraft, previewHashValue: string) {
  validateDraft(draft);
  return withSerializable(async (tx) => {
    await assertActorRightsTx(tx, actor);
    await validateRelationsTx(tx, actor.organizationId, draft);
    const context = await computePreviewContextTx(tx, actor, draft);
    const expected = previewHash({
      kind: 'create',
      actor,
      effectiveDate: context.effectiveDate,
      draft: normalizeDraft(draft),
      snapshot: previewSnapshot(context),
    });
    if (!previewHashValue || previewHashValue !== expected) throw hashMismatch();
    const created = await tx.rechargeProgram.create({
      data: {
        organizationId: actor.organizationId,
        status: 'PAUSED',
        version: 1,
        createdById: actor.id,
        ...programData(draft),
      },
      select: { id: true, status: true, version: true },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'recharge.create',
      subjectType: 'recharge_program',
      subjectId: created.id,
      data: {
        name: draft.name.trim(),
        reason: normalizeReason(draft.reason),
        leaveTypeId: draft.leaveTypeId,
        cadence: draft.cadence,
        scope: draft.scope,
        quantity: draft.quantity,
      },
    }, tx);
    return created;
  }, { timeout: 30_000 });
}

/**
 * Édition : le calendrier (cadence, première date, fin, jour/mois) est figé dès
 * qu'une occurrence a été exécutée. La quantité, le nom, le motif et le périmètre
 * restent modifiables pour les occurrences futures ; l'historique gelé ne bouge pas.
 */
export async function updateRechargeProgram(
  actor: RechargeActor,
  id: string,
  draft: RechargeDraft,
  previewHashValue: string,
) {
  validateDraft(draft);
  return withSerializable(async (tx) => {
    await assertActorRightsTx(tx, actor);
    const program = await tx.rechargeProgram.findFirst({ where: { id, organizationId: actor.organizationId }, select: PROGRAM_SELECT });
    if (!program) throw notFound('Programme de recharge');
    await validateRelationsTx(tx, actor.organizationId, draft, { allowInactiveUsers: true });
    const runCount = await tx.rechargeRun.count({ where: { programId: id } });
    const changes = calendarChanges(specOf(program as unknown as ProgramRow), toSpec(draft));
    if (runCount > 0 && changes.length > 0) {
      throw conflict(
        'calendar_locked',
        `Le calendrier ne peut plus être modifié car des occurrences ont déjà été exécutées (${changes.join(', ')}). Créez un nouveau programme pour un autre rythme.`,
      );
    }
    const context = await computePreviewContextTx(tx, actor, draft, { allowInactiveUsers: true });
    const expected = previewHash({
      kind: 'edit',
      actor,
      effectiveDate: context.effectiveDate,
      programId: program.id,
      programVersion: program.version,
      draft: normalizeDraft(draft),
      snapshot: { ...previewSnapshot(context), currentVersion: program.version, runCount },
    });
    if (!previewHashValue || previewHashValue !== expected) throw hashMismatch();
    const updated = await tx.rechargeProgram.update({
      where: { id },
      data: { ...programData(draft), version: { increment: 1 } },
      select: { id: true, version: true },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'recharge.update',
      subjectType: 'recharge_program',
      subjectId: id,
      data: {
        name: draft.name.trim(),
        reason: normalizeReason(draft.reason),
        leaveTypeId: draft.leaveTypeId,
        cadence: draft.cadence,
        scope: draft.scope,
        quantity: draft.quantity,
        version: updated.version,
      },
    }, tx);
    return updated;
  }, { timeout: 30_000 });
}

/**
 * Activation / pause. Une activation exige un aperçu hashé et fixe la date
 * d'effet à aujourd'hui (fuseau de l'organisation) : aucune occurrence passée
 * n'est créditée. Une pause n'écrit aucun crédit et ne conserve pas de dette.
 */
export async function setRechargeProgramStatus(
  actor: RechargeActor,
  id: string,
  active: boolean,
  options: { previewHash?: string | null; reason?: string | null } = {},
) {
  return withSerializable(async (tx) => {
    await assertActorRightsTx(tx, actor);
    const program = await tx.rechargeProgram.findFirst({ where: { id, organizationId: actor.organizationId }, select: PROGRAM_SELECT });
    if (!program) throw notFound('Programme de recharge');
    const reason = normalizeReason(options.reason);
    if (!active) {
      if (program.status === 'PAUSED') return { id: program.id, status: 'PAUSED' as const, activationEffectiveDate: program.activationEffectiveDate };
      const updated = await tx.rechargeProgram.update({
        where: { id },
        data: { status: 'PAUSED', ...(reason ? { reason } : {}) },
        select: { id: true, status: true, activationEffectiveDate: true },
      });
      await audit({
        organizationId: actor.organizationId,
        actorId: actor.id,
        action: 'recharge.pause',
        subjectType: 'recharge_program',
        subjectId: id,
        data: { name: program.name, ...(reason ? { reason } : {}) },
      }, tx);
      return updated;
    }

    if (program.status === 'ACTIVE') {
      // Rejeu sans effet : ni motif, ni version, ni audit ne sont modifiés hors
      // d'une activation réelle (le motif s'édite via updateRechargeProgram).
      return { id: program.id, status: 'ACTIVE' as const, activationEffectiveDate: program.activationEffectiveDate };
    }

    await assertActiveLeaveTypeTx(tx, actor.organizationId, program.leaveTypeId);
    const period = await organizationLeavePeriod(tx, actor.organizationId);
    const effectiveDate = todayISO(period.timezone);
    const draft: RechargeDraft = {
      name: program.name,
      reason: reason ?? program.reason,
      leaveTypeId: program.leaveTypeId,
      cadence: program.cadence as RechargeCadence,
      firstDate: program.firstDate,
      endDate: program.endDate,
      dayOfMonth: program.dayOfMonth,
      monthOfYear: program.monthOfYear,
      quantity: Number(program.quantity),
      scope: program.scope as RechargeScope,
      teamId: program.teamId,
      userIds: parseStringArray(program.userIds),
    };
    const context = await computePreviewContextTx(tx, actor, draft, { effectiveDate, allowInactiveUsers: true });
    if (context.activationBlocked) {
      throw new DomainError(context.activationBlocked.code, context.activationBlocked.message, 422);
    }
    const expected = previewHash({
      kind: 'activation',
      actor,
      effectiveDate,
      programId: program.id,
      programVersion: program.version,
      snapshot: previewSnapshot(context),
    });
    if (!options.previewHash || options.previewHash !== expected) throw hashMismatch();
    const updated = await tx.rechargeProgram.update({
      where: { id },
      data: {
        status: 'ACTIVE',
        activationEffectiveDate: effectiveDate,
        activatedAt: new Date(),
        activatedById: actor.id,
        ...(reason ? { reason } : {}),
      },
      select: { id: true, status: true, activationEffectiveDate: true },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'recharge.activate',
      subjectType: 'recharge_program',
      subjectId: id,
      data: {
        name: program.name,
        effectiveDate,
        ...(reason ? { reason } : {}),
        skippedPast: context.pastOccurrenceCount,
        pastOccurrences: context.pastOccurrences,
      },
    }, tx);
    return updated;
  }, { timeout: 30_000 });
}

/**
 * Plan de rattrapage unique, utilisé par l'aperçu ET revalidé dans la
 * transaction de préparation. Il ne retient que le périmètre gelé, réévalue
 * l'éligibilité réelle (personne, compte, type, clôture) et inclut type,
 * quantité, année et motifs dans l'empreinte.
 */
async function computeCatchUpPlanTx(
  tx: Tx,
  actor: RechargeActor,
  program: ProgramRow,
  occurrenceDate: string,
  run: {
    status: string;
    beneficiaryIds: Prisma.JsonValue | null;
    quantity: Prisma.Decimal | number;
    programVersion: number;
    leaveTypeId: string | null;
    reason: string | null;
    accountYear: number | null;
  },
): Promise<CatchUpPlan> {
  const leaveTypeId = run.leaveTypeId ?? program.leaveTypeId;
  await assertActiveLeaveTypeTx(tx, actor.organizationId, leaveTypeId);
  const period = await organizationLeavePeriod(tx, actor.organizationId);
  const effectiveDate = todayISO(period.timezone);
  if (occurrenceDate > effectiveDate) {
    throw new DomainError('invalid_occurrence', 'Impossible de rattraper une occurrence future.', 422);
  }

  const frozen = uniqueSorted(parseStringArray(run.beneficiaryIds));
  const already = await postedBeneficiaryIdsTx(tx, program.id, occurrenceDate);
  const missingIds = frozen.filter((id) => !already.has(id));

  // L'année du compte est celle du run (gel historique) ; à défaut, on la
  // recalcule depuis la date d'occurrence et la période de l'organisation.
  const accountYear = run.accountYear ?? periodYearForDate(occurrenceDate, period.config);
  const { periodStart } = periodBoundsForYear(accountYear, period.config);

  const closeout = await tx.closeoutRun.findUnique({
    where: { organizationId_year: { organizationId: actor.organizationId, year: accountYear } },
    select: { status: true },
  });
  if (closeout?.status === 'PENDING') {
    throw new DomainError('period_closing', 'La clôture de cet exercice est en cours : attendez sa fin avant de rattraper.', 409);
  }
  if (closeout?.status === 'COMPLETED') {
    throw new DomainError('period_closed', 'Cet exercice est clôturé : aucun rattrapage ne peut y être ajouté.', 409);
  }

  // On ne re-résout PAS le périmètre courant du programme (équipes, scope,
  // userIds actuels) : seuls les identifiants GELÉS du run sont réévalués, avec
  // des contrôles frais (personne active du tenant, compte gelé/verrouillé,
  // clôture). Un bénéficiaire historique sorti de la sélection reste créditable.
  const users = missingIds.length === 0 ? [] : await tx.user.findMany({
    where: { id: { in: missingIds }, organizationId: actor.organizationId },
    select: { id: true, firstName: true, lastName: true, displayName: true, status: true, deletedAt: true },
    orderBy: { id: 'asc' },
  });
  const userById = new Map(users.map((u) => [u.id, u]));
  const accounts = missingIds.length === 0 ? [] : await tx.leaveBalanceAccount.findMany({
    where: { leaveTypeId, userId: { in: missingIds }, periodStart },
    select: { userId: true, frozen: true, locked: true },
  });
  const accountState = new Map<string, 'frozen' | 'locked'>();
  for (const a of accounts) {
    if (a.frozen) accountState.set(a.userId, 'frozen');
    else if (a.locked) accountState.set(a.userId, 'locked');
  }

  const creditable: CatchUpPlan['creditable'] = [];
  const ignored: CatchUpPlan['ignored'] = [];
  for (const id of missingIds) {
    const user = userById.get(id);
    const name = user ? user.displayName ?? `${user.firstName} ${user.lastName}`.trim() : 'Personne inconnue';
    if (!user) {
      ignored.push({ id, name, reason: 'personne supprimée ou hors organisation' });
      continue;
    }
    if (user.status !== 'ACTIVE' || user.deletedAt !== null) {
      ignored.push({ id, name, reason: 'personne inactive ou supprimée' });
      continue;
    }
    const state = accountState.get(id);
    if (state === 'frozen') { ignored.push({ id, name, reason: 'compte gelé' }); continue; }
    if (state === 'locked') { ignored.push({ id, name, reason: 'compte verrouillé' }); continue; }
    creditable.push({ id, name });
  }

  const quantity = Number(run.quantity);
  const hash = creditable.length === 0 ? null : previewHash({
    kind: 'catchup',
    actor,
    effectiveDate,
    programId: program.id,
    programVersion: run.programVersion,
    occurrenceDate,
    snapshot: {
      runStatus: run.status,
      leaveTypeId,
      quantity,
      accountYear,
      totalTargets: frozen.length,
      alreadyIds: uniqueSorted([...already]),
      creditableIds: uniqueSorted(creditable.map((u) => u.id)),
      ignored: ignored.map((u) => ({ id: u.id, reason: u.reason })),
    },
  });
  return { leaveTypeId, accountYear, quantity, closeoutStatus: closeout?.status ?? null, creditable, ignored, hash };
}

/**
 * Aperçu du rattrapage : uniquement une occurrence déjà exécutée et rejouable,
 * sur le périmètre GELÉ. Aucune extension à des entrants arrivés après l'occurrence.
 */
export async function previewRechargeCatchUp(
  actor: RechargeActor,
  id: string,
  occurrenceDate: string,
): Promise<RechargeCatchUpPreview> {
  if (!isValidISODate(occurrenceDate)) throw new DomainError('invalid_date', 'Date d’occurrence invalide (AAAA-MM-JJ).');
  return withSerializable(async (tx) => {
    await assertActorRightsTx(tx, actor);
    const program = await tx.rechargeProgram.findFirst({ where: { id, organizationId: actor.organizationId }, select: PROGRAM_SELECT });
    if (!program) throw notFound('Programme de recharge');
    if (program.status !== 'ACTIVE') {
      throw conflict('program_paused', 'Ce programme est en pause : réactivez-le avant de rattraper une occurrence.');
    }
    const period = await organizationLeavePeriod(tx, actor.organizationId);
    const today = todayISO(period.timezone);
    if (occurrenceDate > today) throw new DomainError('invalid_occurrence', 'Impossible de rattraper une occurrence future.', 422);
    if (!isOccurrenceDate(specOf(program as unknown as ProgramRow), occurrenceDate)) {
      throw new DomainError('invalid_occurrence', 'Cette date ne correspond pas à une occurrence du programme.', 422);
    }
    const run = await tx.rechargeRun.findUnique({
      where: { programId_occurrenceDate: { programId: id, occurrenceDate } },
      select: {
        status: true,
        beneficiaryIds: true,
        quantity: true,
        programVersion: true,
        leaveTypeId: true,
        reason: true,
        accountYear: true,
      },
    });
    if (!run) throw new DomainError('run_missing', 'Aucune occurrence exécutée à rattraper pour cette date.', 404);
    if (!isRechargeRunReplayable(run.status)) {
      throw new DomainError('run_terminal', 'Cette occurrence est déjà soldée : le rattrapage n’est pas nécessaire.', 409);
    }
    const plan = await computeCatchUpPlanTx(
      tx,
      actor,
      program as unknown as ProgramRow,
      occurrenceDate,
      run,
    );
    const frozen = parseStringArray(run.beneficiaryIds);
    const already = await postedBeneficiaryIdsTx(tx, id, occurrenceDate);
    return {
      programId: program.id,
      programName: program.name,
      occurrenceDate,
      runStatus: run.status,
      programVersion: run.programVersion,
      quantity: plan.quantity,
      leaveTypeId: plan.leaveTypeId,
      accountYear: plan.accountYear,
      totalTargets: frozen.length,
      alreadyPosted: already.size,
      missing: plan.creditable,
      creditable: plan.creditable,
      ignored: plan.ignored,
      hash: plan.hash,
    };
  }, { timeout: 30_000 });
}

/**
 * Rattrapage explicite : complète les écritures manquantes d'une occurrence
 * rejouable, sur le périmètre gelé. Refusé si le programme est en pause, si la
 * date est future/hors calendrier ou si l'aperçu a changé.
 */
export async function catchUpRechargeOccurrence(
  actor: RechargeActor,
  id: string,
  occurrenceDate: string,
  previewHashValue: string,
  reason?: string | null,
): Promise<RechargeOccurrenceOutcome> {
  const preview = await previewRechargeCatchUp(actor, id, occurrenceDate);
  if (!preview.hash || preview.creditable.length === 0) {
    throw conflict(
      'nothing_to_catch_up',
      preview.ignored.length > 0
        ? 'Aucun bénéficiaire n’est créditable : les personnes restantes sont inactives ou leur compte est indisponible.'
        : 'Toutes les écritures de cette occurrence sont déjà présentes.',
    );
  }
  if (!previewHashValue || previewHashValue !== preview.hash) throw hashMismatch();
  const program = await db.rechargeProgram.findFirst({
    where: { id, organizationId: actor.organizationId },
    select: PROGRAM_SELECT,
  });
  if (!program) throw notFound('Programme de recharge');
  // Le motif de la tentative est un simple libellé d'audit : il ne modifie
  // jamais le programme ni le motif figé dans le grand livre.
  return executeOccurrence(program as unknown as ProgramRow, occurrenceDate, {
    actorId: actor.id,
    catchUp: true,
    catchUpHash: previewHashValue,
    attemptReason: normalizeReason(reason),
  });
}

export interface RechargeHistoryItem {
  id: string;
  occurrenceDate: string;
  status: string;
  posted: number;
  skipped: number;
  failed: number;
  programVersion: number;
  quantity: number;
  executedAt: Date;
  updatedAt: Date;
  replayable: boolean;
  deferred: boolean;
}

export async function listRechargePrograms(actor: RechargeActor) {
  await withSerializable((tx) => assertActorRightsTx(tx, actor), { timeout: 30_000 });
  return db.rechargeProgram.findMany({
    where: { organizationId: actor.organizationId },
    orderBy: [{ status: 'asc' }, { name: 'asc' }, { createdAt: 'desc' }],
    select: {
      ...PROGRAM_SELECT,
      leaveType: { select: { id: true, label: true, active: true } },
      _count: { select: { runs: true } },
    },
  });
}

export async function listRechargeRuns(actor: RechargeActor, programId: string): Promise<RechargeHistoryItem[]> {
  await withSerializable((tx) => assertActorRightsTx(tx, actor), { timeout: 30_000 });
  const program = await db.rechargeProgram.findFirst({ where: { id: programId, organizationId: actor.organizationId }, select: { id: true } });
  if (!program) throw notFound('Programme de recharge');
  const rows = await db.rechargeRun.findMany({
    where: { programId, organizationId: actor.organizationId },
    orderBy: { occurrenceDate: 'desc' },
    take: 200,
    select: {
      id: true, occurrenceDate: true, status: true, posted: true, skipped: true, failed: true,
      programVersion: true, quantity: true, executedAt: true, updatedAt: true,
    },
  });
  return rows.map((row) => ({
    ...row,
    quantity: Number(row.quantity),
    replayable: ['FAILED', 'PARTIAL', 'DEFERRED'].includes(row.status),
    deferred: row.status === 'DEFERRED',
  }));
}

export { nextOccurrence };
