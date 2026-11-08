import { cn } from '@/components/ui';
import type { HandoverStatus } from '@/server/domain/handover';

const states = {
  NOT_REQUESTED: { label: 'Confirmation non demandée', style: 'bg-sunken text-muted' },
  REQUESTED: { label: 'En attente de réponse', style: 'bg-warning-soft text-warning' },
  ACCEPTED: { label: 'Relais confirmé', style: 'bg-success-soft text-success' },
  DECLINED: { label: 'Relais décliné', style: 'bg-danger-soft text-danger' },
  INVALIDATED: { label: 'Confirmation à renouveler', style: 'bg-sunken text-muted' },
};

export function HandoverState({ status }: { status: HandoverStatus | 'NOT_REQUESTED' }) {
  const state = states[status];
  return <span className={cn('inline-flex rounded-full px-2.5 py-1 text-xs font-medium', state.style)}>{state.label}</span>;
}
