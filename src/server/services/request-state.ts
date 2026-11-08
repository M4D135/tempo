// Erreurs du moteur pur traduites en refus métier (rapport B §14) : une
// demande qui a changé d'état entre-temps ou des demi-journées impossibles
// ne finissent plus en erreur 500.

import { DurationError } from '@/server/domain/duration';
import { nextStatus as domainNextStatus, TransitionError, type LeaveRequestStatus, type TransitionAction } from '@/server/domain/state';
import { DomainError } from './errors';

export function asDomainError(error: unknown): unknown {
  if (error instanceof TransitionError) {
    return new DomainError('invalid_transition', 'Cette demande a changé d’état entre-temps. Rechargez la page pour voir son état actuel.', 409);
  }
  if (error instanceof DurationError) return new DomainError(error.code, error.message, 400);
  return error;
}

/** `nextStatus` du moteur ; une transition impossible devient un refus 409. */
export function nextStatus(from: LeaveRequestStatus, action: TransitionAction): LeaveRequestStatus {
  try {
    return domainNextStatus(from, action);
  } catch (error) {
    throw asDomainError(error);
  }
}
