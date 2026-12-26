import { tempo } from '@/server/tempo';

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

export function sameHandoverScope(a: HandoverScope, b: HandoverScope): boolean {
  return tempo('sameHandoverScope', [a, b]);
}

export function shouldInvalidateHandover(before: HandoverRequest, after: HandoverRequest): boolean {
  return tempo('shouldInvalidateHandover', [before, after]);
}

/** Une simple approbation ne change ni la portée ni la version de confirmation. */
export function effectiveHandoverStatus(
  handover: HandoverSnapshot,
  request: HandoverRequest,
): HandoverStatus {
  return tempo('effectiveHandoverStatus', [handover, request]);
}

export function canRequestHandover(request: HandoverRequest, today: string): boolean {
  return tempo('canRequestHandover', [request, today]);
}

export function canRespondToHandover(
  handover: HandoverSnapshot,
  request: HandoverRequest,
  today: string,
): boolean {
  return tempo('canRespondToHandover', [handover, request, today]);
}
