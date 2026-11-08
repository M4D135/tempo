import type { DayPart } from './duration';

export type HandoverStatus = 'REQUESTED' | 'ACCEPTED' | 'DECLINED' | 'INVALIDATED';
export type HandoverResponse = 'ACCEPTED' | 'DECLINED';

/** Le relais porte sur cette passation précise, indépendamment des validations RH. */
export interface HandoverScope {
  startDate: string;
  endDate: string;
  startPart: DayPart;
  endPart: DayPart;
  backupUserId: string | null;
  handoverNote: string | null;
}

export interface HandoverRequest extends HandoverScope {
  userId: string;
  status: string;
}

export interface HandoverSnapshot extends HandoverScope {
  status: HandoverStatus;
  version: number;
}

const ACTIVE_REQUEST_STATUSES = new Set([
  'PENDING', 'APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING',
]);

export function sameHandoverScope(a: HandoverScope, b: HandoverScope): boolean {
  return a.startDate === b.startDate && a.endDate === b.endDate
    && a.startPart === b.startPart && a.endPart === b.endPart
    && a.backupUserId === b.backupUserId
    && a.handoverNote === b.handoverNote;
}

export function shouldInvalidateHandover(before: HandoverRequest, after: HandoverRequest): boolean {
  return !sameHandoverScope(before, after)
    || before.userId !== after.userId
    || after.status === 'CANCELLED' || after.status === 'REJECTED';
}

/** Une simple approbation ne change ni la portée ni la version de confirmation. */
export function effectiveHandoverStatus(
  handover: HandoverSnapshot,
  request: HandoverRequest,
): HandoverStatus {
  return !sameHandoverScope(handover, request)
    || request.status === 'CANCELLED' || request.status === 'REJECTED'
    ? 'INVALIDATED' : handover.status;
}

export function canRequestHandover(request: HandoverRequest, today: string): boolean {
  return !!request.backupUserId && ACTIVE_REQUEST_STATUSES.has(request.status)
    && request.endDate >= today;
}

export function canRespondToHandover(
  handover: HandoverSnapshot,
  request: HandoverRequest,
  today: string,
): boolean {
  return canRequestHandover(request, today)
    && effectiveHandoverStatus(handover, request) === 'REQUESTED';
}
