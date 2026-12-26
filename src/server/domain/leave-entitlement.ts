import { tempo } from '@/server/tempo';

export type LeaveEntitlementKind = 'SICK_CARRYOVER' | 'SPLITTING';
export type LeaveEntitlementStatus = 'OPEN' | 'CREDITED' | 'NO_CREDIT' | 'CANCELLED';
export type LeaveEntitlementDecision = 'CREDIT' | 'NO_CREDIT';

export class LeaveEntitlementError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'LeaveEntitlementError';
  }
}

export interface NormalizedLeaveEntitlementDraft {
  kind: LeaveEntitlementKind;
  userId: string;
  leaveTypeId: string;
  sourcePeriodStart: string;
  quantity: number;
  basis: string;
  returnDate: string | null;
  informationDate: string | null;
  deadlineDate: string | null;
  clientRequestId: string;
}

export interface NormalizedLeaveEntitlementDecision {
  decision: LeaveEntitlementDecision;
  rightsAlreadyCarried: boolean | null;
  comment: string;
  confirm: boolean;
}

export interface CreditPreconditionsInput {
  kind: LeaveEntitlementKind;
  sourceClosed: boolean;
  rightsAlreadyCarried: boolean | null;
  expiredOnSource: number;
  alreadyCreditedForSource: number;
  quantity: number;
}

export type CreditPreconditionsResult =
  | { ok: true }
  | { ok: false; code: string; message: string };

export function validateLeaveEntitlementDraft(input: unknown): NormalizedLeaveEntitlementDraft {
  return tempo('leaveEntitlementDraft', input ?? null, LeaveEntitlementError);
}

export function validateLeaveEntitlementDecision(input: unknown): NormalizedLeaveEntitlementDecision {
  return tempo('leaveEntitlementDecision', input ?? null, LeaveEntitlementError);
}

export function creditPreconditions(input: CreditPreconditionsInput): CreditPreconditionsResult {
  return tempo('creditPreconditions', input);
}

export function creditReason(kind: LeaveEntitlementKind, caseId: string): string {
  return kind === 'SICK_CARRYOVER' ? `Report maladie décidé · ${caseId}` : `Fractionnement décidé · ${caseId}`;
}
