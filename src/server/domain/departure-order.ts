import { diffDays, isValidISODate } from '@/lib/dates';

export type DepartureOrderStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';

export class DepartureOrderError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'DepartureOrderError';
  }
}

export interface NormalizedDepartureOrderDraft {
  teamId: string;
  periodStart: string;
  periodEnd: string;
  criteria: string;
  consultationReference: string | null;
  clientRequestId: string;
}

export interface EntryPosition {
  leaveRequestId: string;
  position: number;
}

export interface RequestPeriod {
  startDate: string;
  endDate: string;
}

export interface CivilPeriod {
  start: string;
  end: string;
}

const CLIENT_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function validateDepartureOrderDraft(input: unknown): NormalizedDepartureOrderDraft {
  const root = record(input);
  const teamId = text(root.teamId);
  if (!teamId) throw new DepartureOrderError('invalid_team', 'Choisissez une équipe.');

  const periodStart = text(root.periodStart);
  const periodEnd = text(root.periodEnd);
  if (!isValidISODate(periodStart) || !isValidISODate(periodEnd) || periodEnd < periodStart) {
    throw new DepartureOrderError('invalid_period', 'La période doit contenir deux dates civiles valides, début avant ou égal à fin.');
  }
  if (diffDays(periodStart, periodEnd) > 366) {
    throw new DepartureOrderError('period_too_long', 'La période choisie ne peut pas dépasser 366 jours.');
  }

  const criteria = text(root.criteria);
  if (!criteria) throw new DepartureOrderError('criteria_required', 'Indiquez les critères appliqués.');
  if (criteria.length > 2000) throw new DepartureOrderError('criteria_too_long', 'Les critères ne peuvent pas dépasser 2 000 caractères.');

  const rawReference = text(root.consultationReference);
  if (rawReference.length > 300) throw new DepartureOrderError('reference_too_long', 'La référence ne peut pas dépasser 300 caractères.');

  const clientRequestId = text(root.clientRequestId).toLowerCase();
  if (!CLIENT_REQUEST_ID.test(clientRequestId)) throw new DepartureOrderError('invalid_request_id', 'Identifiant de soumission invalide.');

  return {
    teamId,
    periodStart,
    periodEnd,
    criteria,
    consultationReference: rawReference.length === 0 ? null : rawReference,
    clientRequestId,
  };
}

export function validateEntryPositions(entries: unknown): EntryPosition[] {
  if (!Array.isArray(entries)) throw new DepartureOrderError('invalid_entries', 'La liste des demandes est invalide.');
  if (entries.length > 500) throw new DepartureOrderError('too_many_entries', 'Une décision ne peut pas contenir plus de 500 demandes.');

  const seenRequests = new Set<string>();
  const seenPositions = new Set<number>();
  const parsed: EntryPosition[] = [];

  for (const raw of entries) {
    const item = record(raw);
    const leaveRequestId = text(item.leaveRequestId);
    const position = item.position;
    if (!leaveRequestId || typeof position !== 'number' || !Number.isInteger(position) || position < 1) {
      throw new DepartureOrderError('invalid_entries', 'Chaque ligne doit avoir une demande et une position entière positive.');
    }
    if (seenRequests.has(leaveRequestId)) throw new DepartureOrderError('duplicate_request', 'Une même demande ne peut pas être ajoutée deux fois.');
    if (seenPositions.has(position)) throw new DepartureOrderError('duplicate_position', 'Deux lignes ne peuvent pas avoir la même position.');
    seenRequests.add(leaveRequestId);
    seenPositions.add(position);
    parsed.push({ leaveRequestId, position });
  }

  return parsed
    .sort((a, b) => a.position - b.position)
    .map((entry, index) => ({ leaveRequestId: entry.leaveRequestId, position: index + 1 }));
}

export function validateInformedOn(value: unknown, today: string): string {
  const informedOn = text(value);
  if (!isValidISODate(informedOn) || informedOn > today) {
    throw new DepartureOrderError('invalid_informed_on', 'La date d’information doit être une date civile valide, pas dans le futur.');
  }
  return informedOn;
}

export function requestOverlapsPeriod(request: RequestPeriod, period: CivilPeriod): boolean {
  return request.startDate <= period.end && period.start <= request.endDate;
}
