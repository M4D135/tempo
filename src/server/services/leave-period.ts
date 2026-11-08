import type { Prisma } from '@/generated/prisma/client';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { isAnnualPeriodStart, parseLeavePeriod, type LeavePeriodConfig } from '@/server/domain/period';
import { audit } from './audit';
import { conflict, DomainError, forbidden, notFound } from './errors';
import { lockOrganizationSettings } from './organization-settings';
import { withSerializable } from './transactions';

type Tx = Prisma.TransactionClient;

export async function organizationLeavePeriod(tx: Pick<Tx, 'organization'>, organizationId: string) {
  const org = await tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true, timezone: true } });
  if (!org) throw notFound('Organisation');
  return { config: parseLeavePeriod(org.settings), timezone: org.timezone };
}

export async function userLeavePeriod(tx: Pick<Tx, 'user'>, userId: string, organizationId?: string) {
  const user = await tx.user.findFirst({ where: { id: userId, ...(organizationId ? { organizationId } : {}) },
    select: { organizationId: true, organization: { select: { settings: true, timezone: true } } } });
  if (!user) throw notFound('Utilisateur');
  return { organizationId: user.organizationId, config: parseLeavePeriod(user.organization.settings), timezone: user.organization.timezone };
}

export async function updateLeavePeriod(actor: { id: string; organizationId: string }, input: LeavePeriodConfig & {
  inactivityProjectionMonths: number; confirmPeriodChange?: boolean;
}) {
  if (!isAnnualPeriodStart(input.startMonth, input.startDay)) throw new DomainError('invalid_period', 'Choisissez un début valable chaque année ; le 29 février n’est pas possible.');
  if (!Number.isInteger(input.inactivityProjectionMonths) || input.inactivityProjectionMonths < 1 || input.inactivityProjectionMonths > 12) {
    throw new DomainError('invalid_projection', 'L’alerte sans congé se règle de 1 à 12 mois.');
  }
  return withSerializable(async (tx) => {
    const before = await lockOrganizationSettings(tx, actor.organizationId);
    const fresh = await tx.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } });
    if (!fresh || !(await getFreshEffectivePermissions(actor.id))?.has('leaveperiod.manage')) throw forbidden('Régler la période de congés demande le droit correspondant.');
    const previous = parseLeavePeriod(before);
    const changed = previous.startMonth !== input.startMonth || previous.startDay !== input.startDay;
    if (changed) {
      if (!input.confirmPeriodChange) throw new DomainError('confirmation_required', 'Confirmez la période commune à tous les types de congés de l’organisation.');
      const hasAccount = await tx.leaveBalanceAccount.findFirst({ where: { user: { organizationId: actor.organizationId } }, select: { id: true } });
      const hasCloseout = await tx.closeoutRun.findFirst({ where: { organizationId: actor.organizationId }, select: { id: true } });
      const hasCase = await tx.leaveEntitlementCase.findFirst({ where: { organizationId: actor.organizationId }, select: { id: true } });
      if (hasAccount || hasCloseout || hasCase) throw conflict('period_has_history', 'Des comptes, clôtures ou dossiers de droits existent déjà. Leurs périodes sont conservées ; un changement nécessite une migration contrôlée des droits.');
    }
    const after = { ...before, leavePeriod: { startMonth: input.startMonth, startDay: input.startDay }, inactivityProjectionMonths: input.inactivityProjectionMonths };
    await tx.organization.update({ where: { id: actor.organizationId }, data: { settings: after as Prisma.InputJsonValue } });
    const limited = (settings: Record<string, unknown>) => ({ leavePeriod: settings.leavePeriod ?? null, inactivityProjectionMonths: settings.inactivityProjectionMonths ?? null });
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'period.update', subjectType: 'organization', subjectId: actor.organizationId,
      data: JSON.parse(JSON.stringify({ before: limited(before), after: limited(after) })) }, tx);
  });
}
