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

const CLIENT_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Validation pure des champs métier. La date civile est validée par le service. */
export function validateBalanceAdjustmentDraft(
  input: BalanceAdjustmentDraft,
): NormalizedBalanceAdjustmentDraft {
  const reason = input.reason.trim();
  const clientRequestId = input.clientRequestId.trim();

  if (!input.leaveTypeId.trim()) {
    throw new BalanceAdjustmentError('leave_type_required', "Le type d'absence est obligatoire.");
  }
  if (!Number.isFinite(input.quantity) || input.quantity === 0) {
    throw new BalanceAdjustmentError('invalid_quantity', 'La correction doit être un nombre non nul.');
  }
  if (Math.round(input.quantity * 2) !== input.quantity * 2) {
    throw new BalanceAdjustmentError(
      'invalid_granularity',
      'La correction doit être exprimée par demi-journée (0,5).',
    );
  }
  // Decimal(8,2) porte au maximum six chiffres avant la virgule.
  if (Math.abs(input.quantity) > 999_999.5) {
    throw new BalanceAdjustmentError('quantity_too_large', 'La correction demandée est trop élevée.');
  }
  if (reason.length < 3) {
    throw new BalanceAdjustmentError('reason_required', 'Expliquez la correction demandée.');
  }
  if (reason.length > 500) {
    throw new BalanceAdjustmentError(
      'reason_too_long',
      'La justification ne peut pas dépasser 500 caractères.',
    );
  }
  if (!CLIENT_REQUEST_ID.test(clientRequestId)) {
    throw new BalanceAdjustmentError('invalid_request_id', 'Identifiant de soumission invalide.');
  }

  return { ...input, leaveTypeId: input.leaveTypeId.trim(), reason, clientRequestId };
}

export function validateBalanceAdjustmentDecision(input: {
  status: BalanceAdjustmentStatus;
  decision: BalanceAdjustmentDecision;
  comment?: string | null;
}): string | null {
  if (input.status !== 'PENDING') {
    throw new BalanceAdjustmentError('already_decided', 'Cette demande a déjà été traitée.');
  }
  const comment = input.comment?.trim() || null;
  if (input.decision === 'reject' && !comment) {
    throw new BalanceAdjustmentError(
      'decision_comment_required',
      'Expliquez au collaborateur pourquoi la correction est refusée.',
    );
  }
  if (comment && comment.length > 2_000) {
    throw new BalanceAdjustmentError(
      'decision_comment_too_long',
      'Le commentaire ne peut pas dépasser 2 000 caractères.',
    );
  }
  return comment;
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
  return existing.leaveTypeId === requested.leaveTypeId
    && existing.effectiveDate === requested.effectiveDate
    && Number(existing.quantity) === requested.quantity
    && existing.reason === requested.reason;
}
