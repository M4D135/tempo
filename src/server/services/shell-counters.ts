// Compteurs de la coquille (constat U10) : pré-validations, notifications et
// messages non lus. Lus par le layout au chargement et par GET
// /api/v1/me/counters pour les rafraîchir sans recharger la page.

import type { SafeUser } from '@/server/auth';
import { db } from '@/server/db';
import { getEffectivePermissions } from '@/server/acl/engine';
import { countActionableApprovalRequests } from './approval-inbox';
import { countActionableBalanceAdjustments } from './balance-adjustments';
import { getActorFeatureAccess } from './feature-navigation';

export interface ShellCounters { pendingApprovals: number; unreadNotifications: number; unreadMessages: number }

export async function getShellCounters(user: SafeUser): Promise<ShellCounters> {
  const [permissions, featureAccess] = await Promise.all([getEffectivePermissions(user.id), getActorFeatureAccess(user)]);
  const [leave, adjustments, unreadNotifications, unreadMessages] = await Promise.all([
    countActionableApprovalRequests(user, permissions.has('request.approve.any')),
    countActionableBalanceAdjustments(user),
    db.notification.count({ where: { userId: user.id, readAt: null } }),
    featureAccess.organization.messaging
      ? db.message.count({ where: { organizationId: user.organizationId, recipientId: user.id, readAt: null } })
      : Promise.resolve(0),
  ]);
  return { pendingApprovals: leave + adjustments, unreadNotifications, unreadMessages };
}
