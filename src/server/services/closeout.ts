// Clôture annuelle des soldes : EXPIRATION sur N, CARRYOVER sur N+1.
//
// Idempotente de deux façons complémentaires :
//   1. globale : un CloseoutRun COMPLETED pour (org, année) → on ne rejoue pas ;
//   2. par compte : une sourceKey `closeout:${year}:${accountId}:…` → ce compte est skippé.
// Pensée pour être lancée une fois par an (script ou action admin), rejouable
// sans effet de bord. Toute écriture passe par des transactions sérialisables.

import { db } from '@/server/db';
import { Prisma } from '@/generated/prisma/client';
import { randomUUID } from 'node:crypto';
import { computeCloseout } from '@/server/domain/closeout';
import { summarize } from '@/server/domain/balance';
import { ensureAccount, postTransaction } from './balances';
import { audit } from './audit';
import { notify } from './notify';
import { getActivePolicy } from './context';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { DomainError, notFound } from './errors';
import { withSerializable } from './transactions';
import { todayISO } from '@/lib/dates';
import { DEFAULT_LEAVE_PERIOD, parseLeavePeriod, periodBoundsForYear, periodYearForDate, type LeavePeriodConfig } from '@/server/domain/period';
import { lockOrganizationSettings } from './organization-settings';

export interface CloseYearResult {
  accounts: number;
  expired: number;
  carried: number;
  skipped: number;
  debts: number;
  caps: Record<string, number | null>;
}

export interface CloseoutPreviewItem {
  userId: string;
  userName: string;
  leaveTypeCode: string;
  leaveTypeLabel: string;
  available: number;
  carryover: number;
  expired: number;
  debt: number;
  limit: number | null;
}

export interface CloseoutPreview {
  year: number;
  items: CloseoutPreviewItem[];
  pendingRequests: {
    id: string;
    userName: string;
    leaveTypeLabel: string;
    startDate: string;
    endDate: string;
    status: string;
  }[];
  totals: { accounts: number; expired: number; carried: number; skipped: number; debts: number };
}

// ── Période CP configurable (décision : une seule période par org) ───────────

/**
 * Une transaction de compte expire au bout de 15 s. Dix minutes laissent une
 * marge importante aux requêtes de préflight tout en permettant de reprendre
 * rapidement un processus tué. Le heartbeat est renouvelé avant chaque étape
 * susceptible d'écrire.
 */
export const CLOSEOUT_LEASE_MS = 10 * 60 * 1000;

function leaseLostError(): DomainError {
  return new DomainError(
    'closeout_lease_lost',
    'Cette exécution de clôture a été remplacée par une reprise plus récente.',
    409,
  );
}

async function renewCloseoutLease(
  runId: string,
  leaseToken: string,
  tx?: Prisma.TransactionClient,
): Promise<void> {
  const client = tx ?? db;
  const renewed = await client.closeoutRun.updateMany({
    where: { id: runId, status: 'PENDING', leaseToken },
    data: { heartbeatAt: new Date() },
  });
  if (renewed.count !== 1) throw leaseLostError();
}

async function settleCloseoutRun(input: {
  organizationId: string;
  year: number;
  actorId: string;
  runId: string;
  leaseToken: string;
  status: 'COMPLETED' | 'FAILED';
  result: Prisma.InputJsonValue;
  auditData: Prisma.InputJsonValue;
}): Promise<void> {
  await withSerializable(async (tx) => {
      const settled = await tx.closeoutRun.updateMany({
        where: {
          id: input.runId,
          status: 'PENDING',
          leaseToken: input.leaseToken,
        },
        data: {
          status: input.status,
          completedAt: new Date(),
          heartbeatAt: new Date(),
          leaseToken: null,
          result: input.result,
        },
      });
      if (settled.count !== 1) throw leaseLostError();

      await audit(
        {
          organizationId: input.organizationId,
          actorId: input.actorId,
          action:
            input.status === 'COMPLETED'
              ? 'balance.close_year'
              : 'balance.close_year.failed',
          subjectType: 'CloseoutRun',
          subjectId: input.runId,
          data: input.auditData,
        },
        tx,
      );
  });
}

/** Adaptateur historique : la définition des bornes est partagée avec les comptes. */
export function periodBoundsForDate(referenceDate: string, period: LeavePeriodConfig = DEFAULT_LEAVE_PERIOD) {
  const label = periodYearForDate(referenceDate, period);
  return { ...periodBoundsForYear(label, period), label };
}

// ── Aperçu (dry-run) ────────────────────────────────────────────────────────

/**
 * Aperçu à effet nul : calcule ce qui serait expiré/reporté pour chaque compte
 * de l'année donnée, sans rien écrire. Aucune transaction, aucun verrou.
 */
export async function previewCloseout(
  organizationId: string,
  year: number,
): Promise<CloseoutPreview> {
  const org = await db.organization.findUnique({ where: { id: organizationId } });
  if (!org) throw notFound('Organisation');
  const period = parseLeavePeriod(org.settings);
  const { periodStart, periodEnd } = periodBoundsForYear(year, period);

  const accounts = await db.leaveBalanceAccount.findMany({
    where: { periodStart, user: { organizationId } },
    include: { leaveType: true, user: { select: { id: true, firstName: true, lastName: true } } },
  });

  const pendingRequests = await db.leaveRequest.findMany({
    where: {
      organizationId,
      status: { in: ['PENDING', 'CHANGES_REQUESTED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] },
      startDate: { lte: periodEnd },
      endDate: { gte: periodStart },
    },
    include: {
      user: { select: { firstName: true, lastName: true } },
      leaveType: { select: { label: true } },
    },
    orderBy: { startDate: 'asc' },
  });

  const items: CloseoutPreviewItem[] = [];
  const totals = { accounts: 0, expired: 0, carried: 0, skipped: 0, debts: 0 };

  for (const account of accounts) {
    const grouped = await db.leaveBalanceTransaction.groupBy({
      by: ['type'],
      where: { accountId: account.id },
      _sum: { quantity: true },
    });
    const summary = summarize(
      grouped.map((g) => ({ type: g.type, quantity: Number(g._sum.quantity ?? 0) })),
    );
    if (Math.abs(summary.available) < 1e-9) {
      totals.skipped++;
      continue;
    }
    let policy = null;
    if (account.leaveType.requiresBalance) {
      policy = await getActivePolicy(account.leaveTypeId, undefined, periodEnd);
      if (!policy) {
        throw new DomainError(
          'policy_not_found',
          `Aucune politique valable au ${periodEnd} pour ${account.leaveType.label}. Clôture refusée.`,
          409,
        );
      }
    }
    const limit = policy?.carryoverLimit != null ? Number(policy.carryoverLimit) : null;
    const { expired, carryover, debt } = computeCloseout({ available: summary.available, carryoverLimit: limit });
    items.push({
      userId: account.userId,
      userName: `${account.user.firstName} ${account.user.lastName}`,
      leaveTypeCode: account.leaveType.code,
      leaveTypeLabel: account.leaveType.label,
      available: summary.available,
      carryover,
      expired,
      debt,
      limit,
    });
    totals.accounts++;
    if (expired > 0) totals.expired++;
    if (carryover > 0) totals.carried++;
    if (debt > 0) totals.debts++;
  }

  return {
    year,
    items,
    pendingRequests: pendingRequests.map((request) => ({
      id: request.id,
      userName: `${request.user.firstName} ${request.user.lastName}`,
      leaveTypeLabel: request.leaveType.label,
      startDate: request.startDate,
      endDate: request.endDate,
      status: String(request.status),
    })),
    totals,
  };
}

// ── Clôture réelle ──────────────────────────────────────────────────────────

/**
 * Clôture tous les comptes de l'organisation pour l'année `year`.
 * Idempotente : un CloseoutRun COMPLETED existe → retourne le résumé sans rien faire.
 * Verrouille chaque compte clôturé (`locked = true`).
 */
export async function closeYear(
  organizationId: string,
  year: number,
  actorId: string,
): Promise<CloseYearResult> {
  const actor = await db.user.findFirst({
    where: { id: actorId, organizationId, status: 'ACTIVE', deletedAt: null },
    select: { id: true },
  });
  if (!actor) throw notFound('Acteur');
  const actorPermissions = await getFreshEffectivePermissions(actorId);
  if (
    !actorPermissions?.has('balance.adjust')
    || !actorPermissions.has('balance.allocate')
  ) {
    throw new DomainError(
      'forbidden',
      'Permissions « balance.adjust » et « balance.allocate » requises.',
      403,
    );
  }
  const org = await db.organization.findUnique({ where: { id: organizationId } });
  if (!org) throw new Error(`Organisation introuvable : ${organizationId}`);
  const period = parseLeavePeriod(org.settings);
  const { periodStart, periodEnd: expirationIso } = periodBoundsForYear(year, period);
  const nextPeriodStart = periodBoundsForYear(year + 1, period).periodStart;
  if (todayISO(org.timezone) < nextPeriodStart) {
    throw new DomainError('closeout_year_not_finished',
      `L’exercice ${year} n’est pas terminé : sa clôture ne peut s’exécuter qu’à partir du ${nextPeriodStart}.`, 409);
  }

  // Idempotence globale + lease atomique. Le token sert de fencing : après la
  // reprise d'un run abandonné, l'ancien processus ne peut plus écrire ni
  // finaliser même s'il revient à la vie.
  const leaseToken = randomUUID();
  const claimedAt = new Date();
  const staleBefore = new Date(claimedAt.getTime() - CLOSEOUT_LEASE_MS);
  const run = await withSerializable(
    async (tx) => {
      const freshPeriod = parseLeavePeriod(await lockOrganizationSettings(tx, organizationId));
      if (freshPeriod.startMonth !== period.startMonth || freshPeriod.startDay !== period.startDay) {
        throw new DomainError('period_changed', 'La période vient de changer. Recalculez l’aperçu avant de clôturer.', 409);
      }
      const existing = await tx.closeoutRun.findUnique({
        where: { organizationId_year: { organizationId, year } },
      });
      if (existing?.status === 'COMPLETED') {
        return { alreadyCompleted: true as const, run: existing };
      }

      if (existing?.status === 'PENDING') {
        const lastHeartbeat = existing.heartbeatAt ?? existing.startedAt;
        if (lastHeartbeat >= staleBefore) {
          throw new DomainError(
            'closeout_in_progress',
            `La clôture ${year} est déjà en cours.`,
            409,
          );
        }

        // Comparaison atomique au heartbeat : si l'ancien worker l'a renouvelé
        // depuis notre lecture, ou si un autre worker a déjà repris, on perd la
        // course sans toucher à son lease.
        const claimed = await tx.closeoutRun.updateMany({
          where: {
            id: existing.id,
            status: 'PENDING',
            OR: [
              { heartbeatAt: { lte: staleBefore } },
              { heartbeatAt: null, startedAt: { lte: staleBefore } },
            ],
          },
          data: {
            startedAt: claimedAt,
            heartbeatAt: claimedAt,
            leaseToken,
            completedAt: null,
            result: Prisma.DbNull,
            actorId,
          },
        });
        if (claimed.count !== 1) {
          throw new DomainError(
            'closeout_in_progress',
            `La clôture ${year} est déjà en cours.`,
            409,
          );
        }

        await audit(
          {
            organizationId,
            actorId,
            action: 'balance.close_year.recover',
            subjectType: 'CloseoutRun',
            subjectId: existing.id,
            data: {
              year,
              previousActorId: existing.actorId ?? null,
              previousStartedAt: existing.startedAt.toISOString(),
              previousHeartbeatAt: existing.heartbeatAt?.toISOString() ?? null,
            },
          },
          tx,
        );
        return {
          alreadyCompleted: false as const,
          run: { id: existing.id },
          leaseToken,
        };
      }

      if (existing?.status === 'FAILED') {
        const claimed = await tx.closeoutRun.updateMany({
          where: { id: existing.id, status: 'FAILED' },
          data: {
            status: 'PENDING',
            startedAt: claimedAt,
            heartbeatAt: claimedAt,
            leaseToken,
            completedAt: null,
            result: Prisma.DbNull,
            actorId,
          },
        });
        if (claimed.count !== 1) {
          throw new DomainError(
            'closeout_in_progress',
            `La clôture ${year} est déjà en cours.`,
            409,
          );
        }
        await audit(
          {
            organizationId,
            actorId,
            action: 'balance.close_year.start',
            subjectType: 'CloseoutRun',
            subjectId: existing.id,
            data: { year, retry: true },
          },
          tx,
        );
        return {
          alreadyCompleted: false as const,
          run: { id: existing.id },
          leaseToken,
        };
      }

      const created = await tx.closeoutRun.create({
        data: {
          organizationId,
          year,
          status: 'PENDING',
          actorId,
          startedAt: claimedAt,
          heartbeatAt: claimedAt,
          leaseToken,
        },
      });
      await audit(
        {
          organizationId,
          actorId,
          action: 'balance.close_year.start',
          subjectType: 'CloseoutRun',
          subjectId: created.id,
          data: { year, retry: false },
        },
        tx,
      );
      return { alreadyCompleted: false as const, run: { id: created.id }, leaseToken };
    },
  );

  if (run.alreadyCompleted) {
    const stored = run.run.result as unknown as Partial<CloseYearResult> | null;
    return {
      accounts: stored?.accounts ?? 0,
      expired: stored?.expired ?? 0,
      carried: stored?.carried ?? 0,
      skipped: stored?.skipped ?? 0,
      debts: stored?.debts ?? 0,
      caps: (stored?.caps as Record<string, number | null>) ?? {},
    };
  }

  const accounts = await db.leaveBalanceAccount.findMany({
    where: { periodStart, user: { organizationId } },
    include: { leaveType: true, user: { select: { id: true, firstName: true, lastName: true, notifyReminders: true } } },
  });
  await renewCloseoutLease(run.run.id, run.leaseToken);

  const result: CloseYearResult = { accounts: 0, expired: 0, carried: 0, skipped: 0, debts: 0, caps: {} };

  // Préflight fail-closed : aucune écriture de solde ni verrou de compte ne
  // commence si un type suivi n'a pas de politique valable à la clôture.
  const requiredTypes = new Map(
    accounts
      .filter((account) => account.leaveType.requiresBalance)
      .map((account) => [account.leaveTypeId, account.leaveType.label]),
  );
  const allTypes = new Map(accounts.map((account) => [account.leaveTypeId, account.leaveType.label]));
  for (const [leaveTypeId, label] of allTypes) {
    await renewCloseoutLease(run.run.id, run.leaseToken);
    const policy = await getActivePolicy(leaveTypeId, undefined, expirationIso);
    if (!policy && requiredTypes.has(leaveTypeId)) {
      const error = new DomainError(
        'policy_not_found',
        `Aucune politique valable au ${expirationIso} pour ${label}. Clôture refusée.`,
        409,
      );
      await settleCloseoutRun({
        organizationId,
        year,
        actorId,
        runId: run.run.id,
        leaseToken: run.leaseToken,
        status: 'FAILED',
        result: { ...result, error: error.message },
        auditData: { year, errorCode: error.code },
      });
      throw error;
    }
    result.caps[leaveTypeId] = policy?.carryoverLimit != null ? Number(policy.carryoverLimit) : null;
  }

  for (const account of accounts) {
    try {
      const perAccount = await withSerializable(
        async (tx) => {
          // Fencing dans la même transaction que les écritures du compte. Une
          // reprise concurrente ne peut donc jamais croiser nos mutations.
          await renewCloseoutLease(run.run.id, run.leaseToken, tx);

          // Relire le verrou dans la transaction : la liste initiale peut être
          // antérieure à une tentative partielle désormais récupérée.
          const currentAccount = await tx.leaveBalanceAccount.findUnique({
            where: { id: account.id },
            select: { locked: true },
          });
          if (!currentAccount || currentAccount.locked) return 'skipped' as const;

          const existingCloseout = await tx.leaveBalanceTransaction.findFirst({
            where: { sourceKey: { startsWith: `closeout:${year}:${account.id}:` } },
            select: { id: true },
          });
          if (existingCloseout) {
            await tx.leaveBalanceAccount.update({
              where: { id: account.id },
              data: { locked: true, lockedAt: new Date() },
            });
            return 'skipped' as const;
          }

          const grouped = await tx.leaveBalanceTransaction.groupBy({
            by: ['type'],
            where: { accountId: account.id },
            _sum: { quantity: true },
          });
          const summary = summarize(
            grouped.map((g) => ({ type: g.type, quantity: Number(g._sum.quantity ?? 0) })),
          );
          const a = summary.available;
          if (Math.abs(a) < 1e-9) {
            // Même sans report, on verrouille le compte clôturé.
            await tx.leaveBalanceAccount.update({
              where: { id: account.id },
              data: { locked: true, lockedAt: new Date() },
            });
            return 'skipped' as const;
          }

          const limit = account.leaveTypeId in result.caps ? result.caps[account.leaveTypeId] : null;
          const { expired, carryover, debt } = computeCloseout({ available: a, carryoverLimit: limit });

          if (expired > 0) {
            await postTransaction(
              tx,
              {
                accountId: account.id,
                sourceKey: `closeout:${year}:${account.id}:expiration`,
                type: 'EXPIRATION',
                quantity: -expired,
                effectiveDate: expirationIso,
                reason: `Clôture ${year} : ${expired} j non reportés`,
                createdById: actorId,
              },
              { role: 'closeout' },
            );
          }
          if (carryover > 0) {
            const next = await ensureAccount(tx, account.userId, account.leaveTypeId, year + 1);
            await postTransaction(
              tx,
              {
                accountId: account.id,
                sourceKey: `closeout:${year}:${account.id}:carry-out`,
                type: 'CARRYOVER_OUT',
                quantity: -carryover,
                effectiveDate: nextPeriodStart,
                reason: `Report ${year} → ${year + 1}`,
                createdById: actorId,
              },
              { role: 'closeout' },
            );
            await postTransaction(
              tx,
              {
                accountId: next.id,
                sourceKey: `closeout:${year}:${account.id}:carry-in`,
                type: 'CARRYOVER',
                quantity: carryover,
                effectiveDate: nextPeriodStart,
                reason: `Report ${year} → ${year + 1}`,
                createdById: actorId,
              },
              { role: 'closeout' },
            );
          }
          if (debt > 0) {
            const next = await ensureAccount(tx, account.userId, account.leaveTypeId, year + 1);
            await postTransaction(
              tx,
              {
                accountId: account.id,
                sourceKey: `closeout:${year}:${account.id}:debt-out`,
                type: 'ADJUSTMENT',
                quantity: debt,
                effectiveDate: nextPeriodStart,
                reason: `Découvert reporté de ${year}`,
                createdById: actorId,
              },
              { role: 'closeout' },
            );
            await postTransaction(
              tx,
              {
                accountId: next.id,
                sourceKey: `closeout:${year}:${account.id}:debt-in`,
                type: 'ADJUSTMENT',
                quantity: -debt,
                effectiveDate: nextPeriodStart,
                reason: `Découvert reporté de ${year}`,
                createdById: actorId,
              },
              { role: 'closeout' },
            );
          }

          // Verrou du compte clôturé (décision : compte seul, pas les demandes).
          await tx.leaveBalanceAccount.update({
            where: { id: account.id },
            data: { locked: true, lockedAt: new Date() },
          });
          return { expired: expired > 0, carried: carryover > 0, debt: debt > 0 } as const;
        },
        { timeout: 15_000 },
      );

      if (perAccount === 'skipped') {
        result.skipped++;
      } else {
        result.accounts++;
        if (perAccount.expired) result.expired++;
        if (perAccount.carried) result.carried++;
        if (perAccount.debt) result.debts++;
      }
    } catch (e) {
      // Marquer le run FAILED uniquement si ce worker possède encore le lease.
      // En cas de reprise, le fencing préserve l'état du nouveau worker.
      const errorMessage = e instanceof Error ? e.message : String(e);
      const errorCode = e instanceof DomainError ? e.code : 'unexpected_error';
      await settleCloseoutRun({
        organizationId,
        year,
        actorId,
        runId: run.run.id,
        leaseToken: run.leaseToken,
        status: 'FAILED',
        result: { ...result, error: errorMessage },
        auditData: { year, ...result, errorCode },
      });
      throw e;
    }
  }

  // Finalisation et audit atomiques, protégés par le même token de fencing.
  await settleCloseoutRun({
    organizationId,
    year,
    actorId,
    runId: run.run.id,
    leaseToken: run.leaseToken,
    status: 'COMPLETED',
    result: result as unknown as Prisma.InputJsonValue,
    auditData: { year, ...result } as unknown as Prisma.InputJsonValue,
  });

  // Notification des collaborateurs concernés (décision : notify() seul, fallback log).
  for (const account of accounts) {
    if (!account.user.notifyReminders) continue; // respecte la préférence
    try {
      await notify({
        userId: account.userId,
        type: 'closeout_completed',
        title: `Clôture des congés ${year}`,
        body: `Vos soldes de l'année ${year} ont été clôturés. Consultez votre compte pour le détail du report.`,
        actionUrl: '/mes-conges',
        sourceKey: `closeout:${organizationId}:${year}:${account.userId}`,
      });
    } catch {
      // Fallback : log système + audit (décision : pas d'email admin).
      console.warn(`[closeout] notification échouée pour ${account.userId} (${year})`);
    }
  }

  return result;
}
