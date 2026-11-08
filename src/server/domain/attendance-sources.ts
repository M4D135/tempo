import { AttendanceError, isAttendanceKind, type AttendancePoint } from './attendance';

export interface AttendanceRawPoint extends AttendancePoint { id: string; recordedAt: number }
export interface AttendanceApprovedSource { proposedPunches: unknown; reviewedAt: number | null }

/** Une correction remplace ses sources exactes ; les pointages ultérieurs
 * restent visibles. Le format historique utilisait la date de validation. */
export function resolveAttendancePoints(raw: readonly AttendanceRawPoint[], correction?: AttendanceApprovedSource | null): AttendancePoint[] {
  if (!correction) return raw.map(({ id, kind, at }) => ({ id, kind, at }));
  const reviewedAt = correction.reviewedAt;
  if (reviewedAt === null || !Number.isFinite(new Date(reviewedAt).getTime())) {
    throw new AttendanceError('invalid_correction_source', 'Une correction approuvée contient une date de décision absente ou invalide. Contactez un administrateur.');
  }
  const legacy = Array.isArray(correction.proposedPunches);
  const payload = correction.proposedPunches as { points?: unknown; sourcePunchIds?: unknown } | null;
  const points = legacy ? correction.proposedPunches : payload?.points;
  const ids = legacy ? [] : payload?.sourcePunchIds;
  if (!Array.isArray(points) || points.length > 64 || !Array.isArray(ids) || ids.some((id) => typeof id !== 'string')
    || points.some((point) => !point || typeof point !== 'object' || !isAttendanceKind(point.kind) || !Number.isSafeInteger(point.at) || !Number.isFinite(new Date(point.at).getTime()))) {
    throw new AttendanceError('invalid_correction_source', 'Une correction enregistrée est illisible. Contactez un administrateur.');
  }
  const sourceIds = new Set<string>(ids);
  return [
    ...points.map((point) => ({ kind: point.kind, at: point.at } as AttendancePoint)),
    ...raw.filter((point) => legacy ? point.recordedAt > reviewedAt : !sourceIds.has(point.id))
      .map(({ id, kind, at }) => ({ id, kind, at })),
  ];
}
