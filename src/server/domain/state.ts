import { tempo } from '@/server/tempo';

export type LeaveRequestStatus =
  | 'DRAFT'
  | 'PENDING'
  | 'CHANGES_REQUESTED'
  | 'APPROVED'
  | 'REJECTED'
  | 'CANCELLATION_PENDING'
  | 'CANCELLED'
  | 'SHORTEN_PENDING';

export type TransitionAction =
  | 'submit'            // DRAFT | CHANGES_REQUESTED → PENDING
  | 'approve'           // PENDING → APPROVED (toutes les étapes approuvées)
  | 'reject'            // PENDING → REJECTED
  | 'request_changes'   // PENDING → CHANGES_REQUESTED
  | 'reopen'            // CHANGES_REQUESTED → DRAFT (le collaborateur reprend)
  | 'cancel'            // DRAFT | PENDING | CHANGES_REQUESTED → CANCELLED
  | 'request_cancellation' // APPROVED → CANCELLATION_PENDING
  | 'approve_cancellation' // CANCELLATION_PENDING → CANCELLED
  | 'reject_cancellation' // CANCELLATION_PENDING → APPROVED
  | 'request_shortening'   // APPROVED → SHORTEN_PENDING
  | 'approve_shortening'   // SHORTEN_PENDING → APPROVED (raccourci appliqué)
  | 'reject_shortening'    // SHORTEN_PENDING → APPROVED (raccourci refusé)
  | 'offboard_cancel';     // DRAFT | PENDING | CHANGES_REQUESTED | APPROVED | CANCELLATION_PENDING | SHORTEN_PENDING → CANCELLED (décision David 2026-10-02)

export class TransitionError extends Error {
  constructor(public action: TransitionAction, public from: LeaveRequestStatus) {
    super(`Transition impossible : ${action} depuis l'état ${from}.`);
    this.name = 'TransitionError';
  }
}

export function nextStatus(from: LeaveRequestStatus, action: TransitionAction): LeaveRequestStatus {
  const status = tempo<LeaveRequestStatus | null>('nextStatus', [from, action]);
  if (!status) throw new TransitionError(action, from);
  return status;
}

export function canTransition(from: LeaveRequestStatus, action: TransitionAction): boolean {
  return tempo('nextStatus', [from, action]) !== null;
}

/** États dans lesquels la demande occupe le calendrier et le solde. */
export function isActive(status: LeaveRequestStatus): boolean {
  return tempo('isActive', status);
}

/** Spec 03 : une absence est commencée dès son premier jour. Une fois
 * commencée, elle ne s'annule ni ne se raccourcit plus ; seule
 * l'administration peut la corriger. */
export function hasStarted(startDate: string, today: string): boolean {
  return tempo('hasStarted', [startDate, today]);
}

/** États modifiables par le collaborateur. */
export function isEditable(status: LeaveRequestStatus): boolean {
  return tempo('isEditable', status);
}
