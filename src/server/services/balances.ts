// Opérations sur les comptes de solde et le grand livre.
// Toute écriture passe par postTransaction (validation de signe et granularité).

import { db } from '@/server/db';
import { summarize, validateEntry, type BalanceSummary, type BalanceTransactionType } from '@/server/domain/balance';
import { planSettlement } from '@/server/domain/closeout';
import { conflict, DomainError } from './errors';
import { audit } from './audit';
import { Prisma } from '@/generated/prisma/client';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { assertISODate, todayISO } from '@/lib/dates';
import { notify } from './notify';
import { getActivePolicy } from './context';
import { randomUUID } from 'node:crypto';
import { isSerializableTransaction, registerBeforeCommit, withSerializable } from './transactions';

import { parseLeavePeriod, periodBoundsForYear, periodYearForDate } from '@/server/domain/period';
import { userLeavePeriod, organizationLeavePeriod } from './leave-period';
import { lockOrganizationSettings } from './organization-settings';

type Tx = Prisma.TransactionClient;

interface AccountTxState {
  id: string;
  userId: string;
  leaveTypeId: string;
  organizationId: string;
  year: number;
  periodEnd: string;
  locked: boolean;
  frozen: boolean;
  closed: boolean;
  delta: number;
  timezone: string;
}

interface LedgerTxState {
  accounts: Map<string, AccountTxState>;
  closedYears: Map<string, boolean>;
}

const ledgerTxStates = new WeakMap<Tx, LedgerTxState>();

/** État par transaction, jamais attaché au client global : une lecture hors
 * transaction (simulation) relit l'état du compte à chaque appel. */
function getLedgerState(tx: Tx): LedgerTxState {
  if ((tx as unknown) === db) return { accounts: new Map(), closedYears: new Map() };
  let state = ledgerTxStates.get(tx);
  if (!state) {
    state = { accounts: new Map(), closedYears: new Map() };
    ledgerTxStates.set(tx, state);
  }
  return state;
}

function roundHalf(value: number): number {
  return Math.round(value * 2) / 2;
}

async function isClosedForAccount(tx: Tx, organizationId: string, year: number): Promise<boolean> {
  const state = getLedgerState(tx);
  const key = `${organizationId}:${year}`;
  const cached = state.closedYears.get(key);
  if (cached !== undefined) return cached;
  const run = await tx.closeoutRun.findUnique({
    where: { organizationId_year: { organizationId, year } },
    select: { status: true },
  });
  const closed = run?.status === 'COMPLETED';
  state.closedYears.set(key, closed);
  return closed;
}

async function loadAccountState(tx: Tx, accountId: string): Promise<AccountTxState> {
  const state = getLedgerState(tx);
  const cached = state.accounts.get(accountId);
  if (cached) return cached;
  const account = await tx.leaveBalanceAccount.findUnique({
    where: { id: accountId },
    include: {
      user: {
        select: {
          organizationId: true,
          organization: { select: { timezone: true } },
        },
      },
    },
  });
  if (!account) throw new Error('Compte de solde introuvable.');
  const year = Number(account.periodStart.slice(0, 4));
  const closed = account.locked || (await isClosedForAccount(tx, account.user.organizationId, year));
  const created: AccountTxState = {
    id: account.id,
    userId: account.userId,
    leaveTypeId: account.leaveTypeId,
    organizationId: account.user.organizationId,
    year,
    periodEnd: account.periodEnd,
    locked: account.locked,
    frozen: account.frozen,
    closed,
    delta: 0,
    timezone: account.user.organization?.timezone ?? 'Europe/Paris',
  };
  state.accounts.set(accountId, created);
  return created;
}

export async function isAccountClosed(tx: Tx, accountId: string): Promise<boolean> {
  return (await loadAccountState(tx, accountId)).closed;
}

export async function ensureAccount(
  tx: Tx,
  userId: string,
  leaveTypeId: string,
  year: number,
) {
  const context = await userLeavePeriod(tx, userId);
  let { periodStart, periodEnd } = periodBoundsForYear(year, context.config);
  const existing = await tx.leaveBalanceAccount.findUnique({
    where: { userId_leaveTypeId_periodStart: { userId, leaveTypeId, periodStart } },
  });
  if (existing) {
    if (existing.periodEnd !== periodEnd) throw conflict('period_mismatch', 'Les bornes de ce compte diffèrent de la période configurée. Faites vérifier ce compte avant toute écriture.');
    await loadAccountState(tx, existing.id);
    return existing;
  }
  const settings = await lockOrganizationSettings(tx, context.organizationId);
  ({ periodStart, periodEnd } = periodBoundsForYear(year, parseLeavePeriod(settings)));
  // Une clôture en cours a déjà chargé ses comptes : un compte créé maintenant lui
  // échapperait et resterait ouvert après elle. Réessayer une fois la clôture terminée.
  const pending = await tx.closeoutRun.findFirst({
    where: { organizationId: context.organizationId, year, status: 'PENDING' },
    select: { id: true },
  });
  if (pending) {
    throw conflict('period_closing', `L’exercice ${year} est en cours de clôture. Réessayez une fois l’opération terminée.`);
  }
  const closed = await isClosedForAccount(tx, context.organizationId, year);
  const created = await tx.leaveBalanceAccount.create({
    data: {
      userId,
      leaveTypeId,
      periodStart,
      periodEnd,
      locked: closed,
      lockedAt: closed ? new Date() : null,
    },
  });
  const state = getLedgerState(tx);
  state.accounts.set(created.id, {
    id: created.id,
    userId,
    leaveTypeId,
    organizationId: context.organizationId,
    year,
    periodEnd,
    locked: closed,
    frozen: false,
    closed,
    delta: 0,
    timezone: context.timezone,
  });
  return created;
}

export async function findOpenAccount(
  tx: Tx,
  userId: string,
  leaveTypeId: string,
  fromYear: number,
  options: { create: boolean },
) {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { organizationId: true },
  });
  if (!user) throw new Error('Utilisateur introuvable pour la recherche d’un exercice ouvert.');
  const { config } = await userLeavePeriod(tx, userId);
  for (let year = fromYear; year <= fromYear + 5; year++) {
    const account = await tx.leaveBalanceAccount.findUnique({
      where: {
        userId_leaveTypeId_periodStart: {
          userId,
          leaveTypeId,
          periodStart: periodBoundsForYear(year, config).periodStart,
        },
      },
    });
    if (account) {
      const state = await loadAccountState(tx, account.id);
      if (!state.closed) return account;
      continue;
    }
    const closed = await isClosedForAccount(tx, user.organizationId, year);
    if (closed) continue;
    if (!options.create) return null;
    return ensureAccount(tx, userId, leaveTypeId, year);
  }
  if (options.create) throw new Error('Aucun exercice ouvert trouvé dans les 5 années suivantes.');
  return null;
}

export async function ensureOpenAccount(
  tx: Tx,
  userId: string,
  leaveTypeId: string,
  year: number,
) {
  const account = await findOpenAccount(tx, userId, leaveTypeId, year, { create: true });
  if (!account) throw new Error('Aucun exercice ouvert trouvé.');
  return account;
}

export async function routeDebit(
  tx: Tx,
  input: { userId: string; leaveTypeId: string; year: number; quantity: number },
) {
  if (input.quantity <= 0) return [];
  const { config } = await userLeavePeriod(tx, input.userId);
  const account = await tx.leaveBalanceAccount.findUnique({
    where: {
      userId_leaveTypeId_periodStart: {
        userId: input.userId,
        leaveTypeId: input.leaveTypeId,
        periodStart: periodBoundsForYear(input.year, config).periodStart,
      },
    },
  });
  let remaining = input.quantity;
  const parts: { account: NonNullable<typeof account>; quantity: number; closed: boolean }[] = [];
  if (account) {
    const state = await loadAccountState(tx, account.id);
    if (!state.closed) return [{ account, quantity: input.quantity, closed: false }];
    const closedPart = Math.min(remaining, Math.max(0, roundHalf(state.delta)));
    if (closedPart > 1e-9) {
      parts.push({ account, quantity: closedPart, closed: true });
      remaining -= closedPart;
    }
  }
  if (remaining > 1e-9) {
    const openAccount = await ensureOpenAccount(tx, input.userId, input.leaveTypeId, input.year);
    parts.push({ account: openAccount, quantity: remaining, closed: false });
  }
  return parts;
}

export interface PostTxInput {
  accountId: string;
  requestId?: string | null;
  adjustmentRequestId?: string | null;
  sourceKey?: string | null;
  type: BalanceTransactionType;
  quantity: number;
  effectiveDate: string;
  reason?: string | null;
  createdById?: string | null;
}

export interface PostTransactionOptions {
  role?: 'closeout' | 'settlement';
  allowFrozen?: boolean;
}

async function netOnAccount(
  tx: Tx,
  accountId: string,
  requestId: string,
  debitType: BalanceTransactionType,
  reversalType: BalanceTransactionType,
): Promise<number> {
  const rows = await tx.leaveBalanceTransaction.findMany({
    where: { accountId, requestId, type: { in: [debitType, reversalType] } },
    select: { quantity: true },
  });
  return rows.reduce((sum, row) => sum + Number(row.quantity), 0);
}

export async function postTransaction(
  tx: Tx,
  input: PostTxInput,
  options?: PostTransactionOptions,
) {
  validateEntry({ type: input.type, quantity: input.quantity });
  const state = await loadAccountState(tx, input.accountId);

  if (
    state.frozen
    && !(
      input.type === 'RESERVATION_RELEASE'
      || input.type === 'RESTITUTION'
      || options?.role
      || options?.allowFrozen
    )
  ) {
    throw conflict(
      'balance_frozen',
      'Ce compte de solde est gelé : seules les annulations d’écritures existantes sont possibles.',
    );
  }

  if (state.closed && !options?.role) {
    if (!isSerializableTransaction(tx)) {
      throw new Error('Écriture sur un exercice clos hors withSerializable : le règlement ne pourrait pas s’exécuter.');
    }
    if (input.quantity > 0) {
      let allowed = false;
      if (input.type === 'RESERVATION_RELEASE' && input.requestId) {
        const net = await netOnAccount(tx, input.accountId, input.requestId, 'RESERVATION', 'RESERVATION_RELEASE') + input.quantity;
        allowed = net <= 1e-9;
      } else if (input.type === 'RESTITUTION' && input.requestId) {
        const net = await netOnAccount(tx, input.accountId, input.requestId, 'CONSUMPTION', 'RESTITUTION') + input.quantity;
        allowed = net <= 1e-9;
      }
      if (!allowed) {
        throw conflict(
          'period_closed',
          `L’exercice ${state.year} est clos. Saisissez cette opération sur l’exercice ouvert.`,
        );
      }
    } else if (input.quantity < 0) {
      if (state.delta + input.quantity < -1e-9) {
        throw new Error('Débit sur un exercice clos au-delà de ce que la transaction y a crédité.');
      }
    }
  }

  const created = await tx.leaveBalanceTransaction.create({
    data: {
      accountId: input.accountId,
      requestId: input.requestId ?? null,
      adjustmentRequestId: input.adjustmentRequestId ?? null,
      sourceKey: input.sourceKey ?? null,
      type: input.type,
      quantity: input.quantity,
      effectiveDate: input.effectiveDate,
      reason: input.reason ?? null,
      createdById: input.createdById ?? null,
    },
  });
  if (state.closed) state.delta += Number(input.quantity);
  return created;
}

export async function summarizeAccount(accountId: string, tx?: Tx): Promise<BalanceSummary> {
  const rows = await (tx ?? db).leaveBalanceTransaction.findMany({ where: { accountId } });
  return summarize(rows.map((r) => ({ type: r.type, quantity: Number(r.quantity) })));
}

/**
 * Solde NET par compte d'une paire (débit, contre-passation) pour une demande.
 * Exemple : (RESERVATION, RESERVATION_RELEASE) → net négatif = encore réservé.
 * Idempotent par construction : après contre-passation complète, net = 0.
 */
export async function netByAccount(
  tx: Tx,
  requestId: string,
  debitType: BalanceTransactionType,
  reversalType: BalanceTransactionType,
): Promise<Map<string, { net: number; effectiveDate: string }>> {
  const rows = await tx.leaveBalanceTransaction.findMany({
    where: { requestId, type: { in: [debitType, reversalType] } },
    orderBy: { createdAt: 'asc' },
  });
  const map = new Map<string, { net: number; effectiveDate: string }>();
  for (const r of rows) {
    const entry = map.get(r.accountId) ?? { net: 0, effectiveDate: r.effectiveDate };
    entry.net += Number(r.quantity);
    map.set(r.accountId, entry);
  }
  return map;
}

/**
 * Contre-passe le net restant d'un type de débit pour une demande
 * (réservations → libérations, consommations → restitutions).
 * Ne poste que si le net est non nul : rejouable sans effet de bord.
 */
export async function reverseOutstanding(
  tx: Tx,
  input: {
    requestId: string;
    debitType: BalanceTransactionType;
    reversalType: BalanceTransactionType;
    actorId?: string | null;
    reason?: string | null;
  },
): Promise<void> {
  const nets = await netByAccount(tx, input.requestId, input.debitType, input.reversalType);
  for (const [accountId, { net, effectiveDate }] of nets) {
    if (net < 0) {
      await postTransaction(tx, {
        accountId,
        requestId: input.requestId,
        type: input.reversalType,
        quantity: -net,
        effectiveDate,
        reason: input.reason ?? null,
        createdById: input.actorId ?? null,
      });
    }
  }
}

/** Soldes d'un utilisateur par type, pour l'année contenant `refDate`.
 *  `leaveTypeId` optionnel : limite au seul compte utile (page de validation).
 *
 *  Optimisation : les transactions ne sont JAMAIS chargées en mémoire — une
 *  seule requête `groupBy` agrège les sommes par (compte, type) en SQL, et
 *  `summarize` travaille sur ces agrégats. Le grand livre ne fait que croître
 *  (append-only) : sans cela, chaque lecture de soldes paierait l'historique
 *  complet. `account` ne contient donc pas `transactions` (les consommateurs
 *  n'utilisent que `id`, `periodStart`, `periodEnd`). */
export async function getBalances(
  userId: string,
  refDate: string,
  leaveTypeId?: string,
  organizationId?: string,
) {
  const { config } = await userLeavePeriod(db, userId, organizationId);
  const { periodStart } = periodBoundsForYear(periodYearForDate(refDate, config), config);
  const accounts = await db.leaveBalanceAccount.findMany({
    where: {
      userId,
      periodStart,
      ...(organizationId
        ? {
            user: { organizationId },
            leaveType: { organizationId },
          }
        : {}),
      ...(leaveTypeId ? { leaveTypeId } : {}),
    },
    include: { leaveType: true },
  });
  const activeAccounts = accounts.filter((a) => a.leaveType.active);
  if (activeAccounts.length === 0) return [];

  const grouped = await db.leaveBalanceTransaction.groupBy({
    by: ['accountId', 'type'],
    where: { accountId: { in: activeAccounts.map((a) => a.id) } },
    _sum: { quantity: true },
  });

  const sumsByAccount = new Map<string, { type: BalanceTransactionType; quantity: number }[]>();
  for (const row of grouped) {
    const list = sumsByAccount.get(row.accountId) ?? [];
    list.push({ type: row.type, quantity: Number(row._sum.quantity ?? 0) });
    sumsByAccount.set(row.accountId, list);
  }

  return activeAccounts
    .sort((a, b) => a.leaveType.sortOrder - b.leaveType.sortOrder)
    .map((account) => ({
      account,
      leaveType: account.leaveType,
      summary: summarize(sumsByAccount.get(account.id) ?? []),
    }));
}

async function settlementCap(tx: Tx, account: AccountTxState): Promise<number | null> {
  const run = await tx.closeoutRun.findUnique({
    where: { organizationId_year: { organizationId: account.organizationId, year: account.year } },
    select: { result: true },
  });
  const result = run?.result as { caps?: Record<string, unknown> } | null;
  if (result?.caps && Object.prototype.hasOwnProperty.call(result.caps, account.leaveTypeId)) {
    const raw = result.caps[account.leaveTypeId];
    if (raw === null) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(0, n) : null;
  }
  const policy = await getActivePolicy(account.leaveTypeId, tx, account.periodEnd);
  return policy?.carryoverLimit != null ? Math.max(0, Number(policy.carryoverLimit)) : null;
}

async function settlePositiveDelta(tx: Tx, account: AccountTxState): Promise<void> {
  const v = account.delta;
  const next = await ensureAccount(tx, account.userId, account.leaveTypeId, account.year + 1);

  const debtOut = await tx.leaveBalanceTransaction.findUnique({
    where: { sourceKey: `closeout:${account.year}:${account.id}:debt-out` },
    select: { quantity: true },
  });
  const repaidRows = await tx.leaveBalanceTransaction.findMany({
    where: {
      accountId: account.id,
      type: 'ADJUSTMENT',
      quantity: { lt: 0 },
      sourceKey: { startsWith: `settlement:${account.id}:debt-repay:` },
    },
    select: { quantity: true },
  });
  const repaid = repaidRows.reduce((sum, row) => sum + Math.abs(Number(row.quantity)), 0);
  const remainingDebt = Math.max(0, Number(debtOut?.quantity ?? 0) - repaid);

  const cap = await settlementCap(tx, account);
  const carriedRows = await tx.leaveBalanceTransaction.groupBy({
    by: ['type'],
    where: { accountId: next.id, type: 'CARRYOVER' },
    _sum: { quantity: true },
  });
  const alreadyCarried = Number(carriedRows[0]?._sum.quantity ?? 0);

  const plan = planSettlement({ v, remainingDebt, cap, alreadyCarried });
  const repay = roundHalf(plan.repay);
  const carry = roundHalf(plan.carry);
  const expire = roundHalf(plan.expire);
  const today = todayISO(account.timezone);

  if (repay > 1e-9) {
    await postTransaction(
      tx,
      {
        accountId: account.id,
        sourceKey: `settlement:${account.id}:debt-repay:${randomUUID()}`,
        type: 'ADJUSTMENT',
        quantity: -repay,
        effectiveDate: today,
        reason: `Remboursement du découvert reporté de ${account.year}`,
        createdById: null,
      },
      { role: 'settlement' },
    );
    await postTransaction(
      tx,
      {
        accountId: next.id,
        sourceKey: `settlement:${account.id}:debt-return:${randomUUID()}`,
        type: 'ADJUSTMENT',
        quantity: repay,
        effectiveDate: today,
        reason: `Remboursement du découvert reporté de ${account.year}`,
        createdById: null,
      },
      { role: 'settlement' },
    );
  }

  if (carry > 1e-9) {
    await postTransaction(
      tx,
      {
        accountId: account.id,
        sourceKey: `settlement:${account.id}:carry-out:${randomUUID()}`,
        type: 'CARRYOVER_OUT',
        quantity: -carry,
        effectiveDate: today,
        reason: `Report ${account.year} → ${account.year + 1} (règlement)`,
        createdById: null,
      },
      { role: 'settlement' },
    );
    await postTransaction(
      tx,
      {
        accountId: next.id,
        sourceKey: `settlement:${account.id}:carry-in:${randomUUID()}`,
        type: 'CARRYOVER',
        quantity: carry,
        effectiveDate: today,
        reason: `Report ${account.year} → ${account.year + 1} (règlement)`,
        createdById: null,
      },
      { role: 'settlement' },
    );
  }

  if (expire > 1e-9) {
    await postTransaction(
      tx,
      {
        accountId: account.id,
        sourceKey: `settlement:${account.id}:expire:${randomUUID()}`,
        type: 'EXPIRATION',
        quantity: -expire,
        effectiveDate: today,
        reason: `Clôture ${account.year} : ${expire} j non reportés (règlement)`,
        createdById: null,
      },
      { role: 'settlement' },
    );
  }
}

export async function settleClosedAccounts(tx: Tx): Promise<void> {
  const state = ledgerTxStates.get(tx);
  if (!state) return;
  for (let tour = 0; tour < 20; tour++) {
    const pending = [...state.accounts.values()]
      .filter((a) => a.closed && Math.abs(a.delta) > 1e-9)
      .sort((a, b) => a.year - b.year);
    if (pending.length === 0) {
      ledgerTxStates.delete(tx);
      return;
    }
    const account = pending[0];
    if (account.delta < -1e-9) {
      throw new Error('Règlement impossible : débit net sur un exercice clos.');
    }
    await settlePositiveDelta(tx, account);
  }
  throw new Error('Règlement des exercices clos : trop d’itérations.');
}

async function firstOpenYear(
  tx: Tx,
  userId: string,
  leaveTypeId: string,
  fromYear: number,
): Promise<number> {
  const account = await findOpenAccount(tx, userId, leaveTypeId, fromYear, { create: false });
  if (account) return Number(account.periodStart.slice(0, 4));
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { organizationId: true },
  });
  if (!user) return fromYear + 1;
  for (let year = fromYear; year <= fromYear + 5; year++) {
    if (!(await isClosedForAccount(tx, user.organizationId, year))) return year;
  }
  return fromYear + 6;
}

/** Ajustement manuel par un administrateur — justification obligatoire. */
export async function adjustBalance(input: {
  organizationId: string;
  actorId: string;
  userId: string;
  leaveTypeId: string;
  year: number;
  quantity: number;
  effectiveDate: string;
  reason: string;
  clientRequestId: string;
  allowProtectedPeriod?: boolean;
}) {
  const actorPermissions = await getFreshEffectivePermissions(input.actorId);
  if (!actorPermissions?.has('balance.adjust')) {
    throw new DomainError('forbidden', 'Permission « balance.adjust » requise.', 403);
  }
  if (!input.reason.trim()) {
    throw new DomainError('reason_required', 'Une justification est obligatoire pour un ajustement de solde.');
  }
  if (
    !Number.isFinite(input.quantity)
    || input.quantity === 0
    || Math.round(input.quantity * 2) !== input.quantity * 2
  ) {
    throw new DomainError('invalid_quantity', 'Quantité invalide (granularité 0,5).');
  }
  if (!Number.isInteger(input.year) || input.year < 2000 || input.year > 2100) {
    throw new DomainError('invalid_year', 'Année de solde invalide.');
  }
  if (input.reason.trim().length > 500) {
    throw new DomainError('reason_too_long', 'La justification ne peut pas dépasser 500 caractères.');
  }
  try {
    assertISODate(input.effectiveDate);
  } catch {
    throw new DomainError('invalid_effective_date', "La date d'effet est invalide.");
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.clientRequestId)) {
    throw new DomainError('invalid_request_id', 'Identifiant de soumission invalide.');
  }
  const sourceKey = `admin-adjustment:${input.organizationId}:${input.actorId}:${input.clientRequestId}`;
  const execute = () => withSerializable(async (tx) => {
    const { config } = await organizationLeavePeriod(tx, input.organizationId);
    if (periodYearForDate(input.effectiveDate, config) !== input.year) {
      throw new DomainError('effective_date_year_mismatch', "La date d’effet doit appartenir à la période du solde (année de début).");
    }
    const [actor, target, leaveType] = await Promise.all([
      tx.user.findFirst({
        where: { id: input.actorId, organizationId: input.organizationId, status: 'ACTIVE', deletedAt: null },
        select: { id: true },
      }),
      tx.user.findFirst({
        where: { id: input.userId, organizationId: input.organizationId },
        select: { id: true, status: true },
      }),
      tx.leaveType.findFirst({
        where: { id: input.leaveTypeId, organizationId: input.organizationId },
        select: { id: true, label: true },
      }),
    ]);
    if (!actor || !target || !leaveType) {
      throw new DomainError(
        'tenant_mismatch',
        'Utilisateur ou type de congé introuvable dans votre organisation.',
        404,
      );
    }
    const existing = await tx.leaveBalanceTransaction.findUnique({
      where: { sourceKey },
      include: { account: true },
    });
    if (existing) {
      if (!(
        existing.account.userId === input.userId
        && existing.account.leaveTypeId === input.leaveTypeId
        && Number(existing.quantity) === input.quantity
        && existing.effectiveDate === input.effectiveDate
        && existing.reason === input.reason.trim()
      )) {
        throw conflict(
          'idempotency_conflict',
          'Cette soumission a déjà été utilisée avec un autre ajustement.',
        );
      }
      return existing;
    }

    const closeout = await tx.closeoutRun.findUnique({
      where: {
        organizationId_year: {
          organizationId: input.organizationId,
          year: input.year,
        },
      },
      select: { status: true },
    });
    if (closeout?.status === 'PENDING') {
      throw conflict(
        'period_closing',
        'La clôture de cette année est en cours. Aucun ajustement ne peut être écrit avant sa fin.',
      );
    }
    const existingAccount = await tx.leaveBalanceAccount.findUnique({
      where: {
        userId_leaveTypeId_periodStart: {
          userId: input.userId,
          leaveTypeId: input.leaveTypeId,
          periodStart: periodBoundsForYear(input.year, config).periodStart,
        },
      },
    });
    const closed = closeout?.status === 'COMPLETED' || !!existingAccount?.locked;
    if (closed) {
      const firstOpen = await firstOpenYear(tx, input.userId, input.leaveTypeId, input.year);
      throw conflict(
        'period_closed',
        `L’exercice ${input.year} est clos : saisissez la correction sur l’exercice ouvert (${firstOpen}).`,
      );
    }
    const accountProtected = !!existingAccount?.frozen || target.status !== 'ACTIVE';
    if (accountProtected && !input.allowProtectedPeriod) {
      throw conflict(
        'protected_balance',
        'Ce solde est gelé ou rattaché à un compte désactivé. Confirmez explicitement la correction exceptionnelle.',
      );
    }
    const account = await ensureAccount(tx, input.userId, input.leaveTypeId, input.year);
    const created = await postTransaction(
      tx,
      {
        accountId: account.id,
        sourceKey,
        type: 'ADJUSTMENT',
        quantity: input.quantity,
        effectiveDate: input.effectiveDate,
        reason: input.reason.trim(),
        createdById: input.actorId,
      },
      { allowFrozen: accountProtected },
    );
    await audit(
      {
        organizationId: input.organizationId,
        actorId: input.actorId,
        action: 'balance.adjust',
        subjectType: 'user',
        subjectId: input.userId,
        data: {
          leaveTypeId: input.leaveTypeId,
          quantity: input.quantity,
          effectiveDate: input.effectiveDate,
          protectedPeriodOverride: accountProtected,
          ledgerTransactionId: created.id,
        },
      },
      tx,
    );
    await notify({
      userId: input.userId,
      type: 'balance_adjusted',
      title: 'Votre solde a été ajusté',
      body: `${input.quantity > 0 ? '+' : ''}${input.quantity.toLocaleString('fr-FR')} jour(s) sur ${leaveType.label}.`,
      actionUrl: '/mes-conges',
      sourceKey: `balance-adjusted:${created.id}`,
    }, tx);
    return created;
  });
  try {
    return await execute();
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const existing = await db.leaveBalanceTransaction.findUnique({
        where: { sourceKey },
        include: { account: true },
      });
      if (
        existing
        && existing.account.userId === input.userId
        && existing.account.leaveTypeId === input.leaveTypeId
        && Number(existing.quantity) === input.quantity
        && existing.effectiveDate === input.effectiveDate
        && existing.reason === input.reason.trim()
      ) {
        return existing;
      }
    }
    throw error;
  }
}

// Règlement A4 : aucune transaction sérialisable ne valide en laissant un
// exercice clos modifié, quel que soit le service appelant.
registerBeforeCommit(settleClosedAccounts);
