import { db } from '@/server/db';
import type { SafeUser } from '@/server/auth';
import { getEffectivePermissions } from '@/server/acl/engine';
import { listPendingHandoverActions } from './handover';
import { getPersonalFeatureState } from './personal-features';

export async function getPersonalActions(actor: SafeUser) {
  const [permissions, features] = await Promise.all([getEffectivePermissions(actor.id), getPersonalFeatureState(actor.organizationId, actor.id)]);
  const where = { organizationId: actor.organizationId, userId: actor.id, status: 'CHANGES_REQUESTED' as const };
  const [changes, handovers] = await Promise.all([
    db.leaveRequest.findMany({
      where, select: { id: true, startDate: true, endDate: true },
      orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
    }),
    listPendingHandoverActions(actor),
  ]);
  return {
    changes, changesTotal: changes.length, handovers,
    canEdit: features.enabled.leave_requests && permissions.has('request.edit.self') && permissions.has('request.create.self'),
  };
}

export type PersonalActionsData = Awaited<ReturnType<typeof getPersonalActions>>;
