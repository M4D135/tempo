import type { SafeUser } from '@/server/auth';
import type { Permission } from '@/server/acl/permissions';
import { todayISO } from '@/lib/dates';
import { avatarPropsFor } from '@/lib/avatar';
import { prioritizeDecisions, type DecisionKind, type DecisionTiming, type DecisionUrgency } from '@/server/domain/decision-inbox';
import { listActionableApprovalSteps } from './approval-inbox';
import { listActionableBalanceAdjustments } from './balance-adjustments';

export interface DecisionInboxItem extends DecisionTiming {
  href: string;
  person: ReturnType<typeof avatarPropsFor>;
  leaveTypeLabel: string;
  quantity: number;
  delegated: boolean;
  urgency: DecisionUrgency;
}
export interface DecisionInboxData {
  items: DecisionInboxItem[];
  total: number;
  urgent: number;
  counts: Record<DecisionKind, number>;
}

/** Les deux pages partagent la même liste autorisée ; ses compteurs en sont dérivés. */
export async function getDecisionInbox(actor: SafeUser, permissions: ReadonlySet<Permission>, today = todayISO(actor.timezone)): Promise<DecisionInboxData> {
  const canApproveAny = permissions.has('request.approve.any');
  const [steps, balances] = await Promise.all([
    canApproveAny || permissions.has('request.approve.team') ? listActionableApprovalSteps(actor, canApproveAny) : Promise.resolve([]),
    permissions.has('balance.adjustment.approve.team') ? listActionableBalanceAdjustments(actor) : Promise.resolve([]),
  ]);
  const candidates: Array<Omit<DecisionInboxItem, 'urgency'>> = [
    ...steps.map((step) => {
      const request = step.leaveRequest;
      const kind: DecisionKind = request.status === 'CANCELLATION_PENDING' ? 'cancellation' : request.status === 'SHORTEN_PENDING' ? 'shortening' : 'leave';
      return {
        id: `request:${request.id}`, kind, href: `/validations/${request.id}`, person: avatarPropsFor(request.user),
        leaveTypeLabel: request.leaveType.label, date: request.startDate, endDate: request.endDate,
        requestedAt: (request.events[0]?.createdAt ?? request.submittedAt ?? request.createdAt).toISOString(),
        quantity: Number(request.chargedQuantity), delegated: !!step.delegatedFromUserId,
      };
    }),
    ...balances.map((request) => ({
      id: `balance:${request.id}`, kind: 'balance' as const, href: `/validations/ajustements/${request.id}`,
      person: avatarPropsFor(request.requester), leaveTypeLabel: request.leaveType.label,
      date: request.effectiveDate, endDate: null, requestedAt: request.createdAt.toISOString(),
      quantity: Number(request.quantity), delegated: !!request.delegatedFromUserId,
    })),
  ];
  const items = prioritizeDecisions(candidates, today);
  const counts: DecisionInboxData['counts'] = { leave: 0, cancellation: 0, shortening: 0, balance: 0 };
  for (const item of items) counts[item.kind]++;
  return { items, total: items.length, urgent: items.filter((item) => item.urgency.urgent).length, counts };
}
