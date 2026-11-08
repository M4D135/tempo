// Machine à états d'une demande de congé.
// Toute transition passe par assertTransition — aucune mise à jour de statut
// ne doit être écrite ailleurs sans elle.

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

const TRANSITIONS: Record<TransitionAction, Array<{ from: LeaveRequestStatus; to: LeaveRequestStatus }>> = {
  submit: [
    { from: 'DRAFT', to: 'PENDING' },
    { from: 'CHANGES_REQUESTED', to: 'PENDING' },
  ],
  approve: [{ from: 'PENDING', to: 'APPROVED' }],
  reject: [{ from: 'PENDING', to: 'REJECTED' }],
  request_changes: [{ from: 'PENDING', to: 'CHANGES_REQUESTED' }],
  reopen: [{ from: 'CHANGES_REQUESTED', to: 'DRAFT' }],
  cancel: [
    { from: 'DRAFT', to: 'CANCELLED' },
    { from: 'PENDING', to: 'CANCELLED' },
    { from: 'CHANGES_REQUESTED', to: 'CANCELLED' },
  ],
  request_cancellation: [{ from: 'APPROVED', to: 'CANCELLATION_PENDING' }],
  approve_cancellation: [{ from: 'CANCELLATION_PENDING', to: 'CANCELLED' }],
  reject_cancellation: [{ from: 'CANCELLATION_PENDING', to: 'APPROVED' }],
  request_shortening: [{ from: 'APPROVED', to: 'SHORTEN_PENDING' }],
  approve_shortening: [{ from: 'SHORTEN_PENDING', to: 'APPROVED' }],
  reject_shortening: [{ from: 'SHORTEN_PENDING', to: 'APPROVED' }],
  offboard_cancel: [
    { from: 'DRAFT', to: 'CANCELLED' },
    { from: 'PENDING', to: 'CANCELLED' },
    { from: 'CHANGES_REQUESTED', to: 'CANCELLED' },
    { from: 'APPROVED', to: 'CANCELLED' },
    { from: 'CANCELLATION_PENDING', to: 'CANCELLED' },
    { from: 'SHORTEN_PENDING', to: 'CANCELLED' },
  ],
};

export class TransitionError extends Error {
  constructor(public action: TransitionAction, public from: LeaveRequestStatus) {
    super(`Transition impossible : ${action} depuis l'état ${from}.`);
    this.name = 'TransitionError';
  }
}

export function nextStatus(from: LeaveRequestStatus, action: TransitionAction): LeaveRequestStatus {
  const rule = TRANSITIONS[action].find((t) => t.from === from);
  if (!rule) throw new TransitionError(action, from);
  return rule.to;
}

export function canTransition(from: LeaveRequestStatus, action: TransitionAction): boolean {
  return TRANSITIONS[action].some((t) => t.from === from);
}

/** États dans lesquels la demande occupe le calendrier et le solde. */
export function isActive(status: LeaveRequestStatus): boolean {
  return (
    status === 'PENDING' ||
    status === 'APPROVED' ||
    status === 'CANCELLATION_PENDING' ||
    status === 'SHORTEN_PENDING'
  );
}

/** Spec 03 : une absence est commencée dès son premier jour. Une fois
 * commencée, elle ne s'annule ni ne se raccourcit plus ; seule
 * l'administration peut la corriger. */
export function hasStarted(startDate: string, today: string): boolean {
  return startDate <= today;
}

/** États modifiables par le collaborateur. */
export function isEditable(status: LeaveRequestStatus): boolean {
  return status === 'DRAFT' || status === 'CHANGES_REQUESTED';
}
