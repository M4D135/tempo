import { createHash } from 'node:crypto';
import type { Prisma } from '@/generated/prisma/client';
import { monthlyAccrualPeriod } from '@/server/domain/accrual';
import { getCurrentPeriod } from '@/server/domain/period';
import { ensureAccount, postTransaction } from './balances';
import { audit } from './audit';
import { conflict, DomainError, notFound } from './errors';

type Tx = Prisma.TransactionClient;
export interface AccrualTarget { organizationId: string; userId: string; leaveTypeId: string; effectiveDate: string }
export type AccrualStatus = 'READY' | 'ALREADY_POSTED' | 'PROTECTED' | 'INACTIVE' | 'NO_POLICY' | 'INVALID_RATE';

/** Même décision pour le job courant, l’aperçu et le rattrapage. Aucune date
 * d’embauche n’est déduite de la date de création d’un compte utilisateur. */
export async function inspectMonthlyAccrual(tx: Tx, target: AccrualTarget) {
  const { organizationId, userId, leaveTypeId, effectiveDate } = target;
  const month = monthlyAccrualPeriod(effectiveDate);
  const organization = await tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
  const user = await tx.user.findFirst({ where: { id: userId, organizationId }, select: { firstName: true, lastName: true, status: true, deletedAt: true } });
  const type = await tx.leaveType.findFirst({ where: { id: leaveTypeId, organizationId }, select: { label: true, active: true, policies: {
    where: { active: true, OR: [{ validFrom: null }, { validFrom: { lte: effectiveDate } }], AND: [{ OR: [{ validTo: null }, { validTo: { gte: effectiveDate } }] }] },
    orderBy: [{ validFrom: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }], take: 1,
    select: { id: true, accrualRate: true, validFrom: true, validTo: true },
  } } });
  if (!organization || !user || !type) throw notFound('Compte d’acquisition');
  const period = getCurrentPeriod(organization.settings, effectiveDate);
  const policy = type.policies[0];
  const quantity = Number(policy?.accrualRate ?? 0);
  const account = await tx.leaveBalanceAccount.findUnique({ where: { userId_leaveTypeId_periodStart: { userId, leaveTypeId, periodStart: period.periodStart } },
    select: { id: true, periodEnd: true, locked: true, frozen: true } });
  const closeout = await tx.closeoutRun.findUnique({ where: { organizationId_year: { organizationId, year: Number(period.periodStart.slice(0, 4)) } }, select: { status: true } });
  const sourceKey = `monthly-accrual:${organizationId}:${userId}:${leaveTypeId}:${month.month}`;
  // Reconnaître les crédits historiques sans clé, même sur une autre période.
  const existing = await tx.leaveBalanceTransaction.findFirst({ where: { type: 'ACCRUAL', account: { userId, leaveTypeId, user: { organizationId }, leaveType: { organizationId } },
    OR: [{ sourceKey }, { effectiveDate: { gte: month.start, lt: month.endExclusive } }] }, select: { id: true } });
  const active = user.status === 'ACTIVE' && !user.deletedAt && type.active;
  const protectedAccount = !!(account?.locked || account?.frozen || closeout?.status === 'COMPLETED' || account && account.periodEnd !== period.periodEnd);
  const validRate = Number.isFinite(quantity) && quantity >= 0 && quantity <= 31 && quantity * 2 === Math.round(quantity * 2);
  const status: AccrualStatus = existing ? 'ALREADY_POSTED' : !active ? 'INACTIVE' : protectedAccount ? 'PROTECTED'
    : !validRate ? 'INVALID_RATE' : !policy || quantity === 0 ? 'NO_POLICY' : 'READY';
  // Un crédit concurrent ou une reprise après réponse perdue ne rend pas le
  // plan caduc. En revanche, personne, politique, bornes et protections le font.
  const fingerprint = createHash('sha256').update(JSON.stringify({ target, period, active, protectedAccount,
    policy: policy ? { ...policy, accrualRate: quantity } : null, locked: !!account?.locked, frozen: !!account?.frozen })).digest('hex');
  return { ...target, month: month.month, ...period, quantity, status, fingerprint, sourceKey,
    userName: `${user.firstName} ${user.lastName}`, leaveTypeLabel: type.label,
    policyId: policy?.id ?? null, policyValidFrom: policy?.validFrom ?? null, policyValidTo: policy?.validTo ?? null };
}
export type AccrualPreviewRow = Awaited<ReturnType<typeof inspectMonthlyAccrual>>;

export async function creditMonthlyAccrual(tx: Tx, target: AccrualTarget, options: { expectedFingerprint?: string; actorId?: string } = {}) {
  const state = await inspectMonthlyAccrual(tx, target);
  if (state.status === 'ALREADY_POSTED') return state.status;
  if (options.expectedFingerprint && state.fingerprint !== options.expectedFingerprint) {
    throw conflict('accrual_preview_changed', 'Les règles ou l’état du compte ont changé. Recalculez l’aperçu avant de continuer.');
  }
  if (state.status === 'INVALID_RATE') throw new DomainError('invalid_accrual_rate', 'Le taux mensuel doit être compris entre 0 et 31 jours, par pas de 0,5.');
  if (state.status !== 'READY') return state.status;
  const account = await ensureAccount(tx, target.userId, target.leaveTypeId, Number(state.periodStart.slice(0, 4)));
  const entry = await postTransaction(tx, { accountId: account.id, sourceKey: state.sourceKey, type: 'ACCRUAL', quantity: state.quantity,
    effectiveDate: target.effectiveDate, reason: `Acquisition mensuelle ${state.month}` });
  await audit({ organizationId: target.organizationId, actorId: options.actorId, action: 'balance.accrual', subjectType: 'user', subjectId: target.userId,
    data: { leaveTypeId: target.leaveTypeId, quantity: state.quantity, effectiveDate: target.effectiveDate, ledgerTransactionId: entry.id } }, tx);
  return 'POSTED' as const;
}
