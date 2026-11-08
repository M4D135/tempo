import type { Prisma } from '@/generated/prisma/client';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import {
  applyLeaveRulesInput,
  leaveRulesChanged,
  parseLeaveRules,
  validateLeaveRulesInput,
  LeaveRulesError,
  type LeaveRules,
  type LeaveRulesInput,
} from '@/server/domain/leave-rules';
import { audit } from './audit';
import { DomainError, forbidden, notFound } from './errors';
import { lockOrganizationSettings } from './organization-settings';
import { withSerializable } from './transactions';

type Tx = Prisma.TransactionClient;

export async function organizationLeaveRules(tx: Pick<Tx, 'organization'>, organizationId: string): Promise<LeaveRules> {
  const organization = await tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
  if (!organization) throw notFound('Organisation');
  return parseLeaveRules(organization.settings);
}

export async function updateLeaveRules(actor: { id: string; organizationId: string }, input: { confirm?: unknown; [key: string]: unknown }): Promise<{ changed: boolean }> {
  let parsed: LeaveRulesInput;
  try {
    parsed = validateLeaveRulesInput(input);
  } catch (error) {
    if (error instanceof LeaveRulesError) throw new DomainError(error.code, error.message);
    throw error;
  }
  const confirm = input.confirm === true;
  return withSerializable(async (tx) => {
    const beforeSettings = await lockOrganizationSettings(tx, actor.organizationId);
    const fresh = await tx.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } });
    if (!fresh || !(await getFreshEffectivePermissions(actor.id))?.has('leaverules.manage')) throw forbidden('Définir les règles de congés demande le droit correspondant.');
    const before = parseLeaveRules(beforeSettings);
    const change = leaveRulesChanged(before, parsed);
    if (!change.any) return { changed: false };
    if (!confirm) throw new DomainError('confirmation_required', 'Confirmez le changement des règles de congés applicables.');
    const now = new Date().toISOString();
    const after = applyLeaveRulesInput(before, parsed, change, actor.id, now);
    const settings = { ...beforeSettings, leaveRules: after };
    await tx.organization.update({ where: { id: actor.organizationId }, data: { settings: settings as Prisma.InputJsonValue } });
    await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'leaverules.update', subjectType: 'organization', subjectId: actor.organizationId,
      data: JSON.parse(JSON.stringify({ before, after })) }, tx);
    return { changed: true };
  });
}
