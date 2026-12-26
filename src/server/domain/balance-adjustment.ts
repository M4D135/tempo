import { tempo } from '@/server/tempo';

export type BalanceAdjustmentDecision = 'approve' | 'reject';
export type BalanceAdjustmentStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export class BalanceAdjustmentError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'BalanceAdjustmentError';
  }
}

export interface BalanceAdjustmentDraft {
  leaveTypeId: string;
  effectiveDate: string;
  quantity: number;
  reason: string;
  clientRequestId: string;
}

export interface NormalizedBalanceAdjustmentDraft extends BalanceAdjustmentDraft {
  reason: string;
  clientRequestId: string;
}

/** Validation pure des champs métier. La date civile est validée par le service. */
export function validateBalanceAdjustmentDraft(
  input: BalanceAdjustmentDraft,
): NormalizedBalanceAdjustmentDraft {
  return tempo('balanceAdjustmentDraft', input, BalanceAdjustmentError);
}

export function validateBalanceAdjustmentDecision(input: {
  status: BalanceAdjustmentStatus;
  decision: BalanceAdjustmentDecision;
  comment?: string | null;
}): string | null {
  return tempo('balanceAdjustmentDecision', input, BalanceAdjustmentError);
}

export function sameBalanceAdjustmentPayload(
  existing: {
    leaveTypeId: string;
    effectiveDate: string;
    quantity: unknown;
    reason: string;
  },
  requested: Pick<
    NormalizedBalanceAdjustmentDraft,
    'leaveTypeId' | 'effectiveDate' | 'quantity' | 'reason'
  >,
): boolean {
  const { leaveTypeId, effectiveDate, quantity, reason } = existing;
  return tempo('sameBalanceAdjustmentPayload', [
    { leaveTypeId, effectiveDate, quantity: Number(quantity), reason }, requested,
  ]);
}
