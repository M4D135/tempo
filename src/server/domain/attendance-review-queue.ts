import { diffDays, isValidISODate } from '@/lib/dates';
import { analyzeAttendance, attendanceVariance, attendanceWorkDate, AttendanceError, type AttendancePoint } from './attendance';
import type { AttendanceMarker } from './attendance-working-time';

/** Défaut F8 : au-delà, une journée est signalée même sans prévu ; jamais fermée automatiquement. */
export const ATTENDANCE_LONG_SESSION_MINUTES = 14 * 60;
/** `WORKING_TIME` (constat R2) : seuls des repères de durée du travail
 * signalent la journée. Classé en dernier, il ne masque aucun autre motif. */
export const ATTENDANCE_REVIEW_TYPES = ['PENDING_CORRECTION', 'OPEN_SESSION', 'LONG_SESSION', 'INCOMPLETE', 'NO_PUNCH', 'DURATION_VARIANCE', 'SOURCE_ERROR', 'WORKING_TIME'] as const;
export type AttendanceReviewType = typeof ATTENDANCE_REVIEW_TYPES[number];
export interface AttendanceReviewRow {
  userId: string; name: string; workDate: string; timeZone: string; type: AttendanceReviewType;
  expectedMinutes: number | null; workedMilliseconds: number | null; deltaMinutes: number | null;
  toleranceMinutes: number; pendingCorrections: number; corrected: boolean; previousApproval: boolean;
  source: 'published_planning' | 'none';
  /** Repères d'aide, jamais bloquants ; vides si aucun. */
  markers: AttendanceMarker[];
}
export interface AttendanceReviewFilters { from: string; to: string; type: AttendanceReviewType | 'ALL'; query: string; page: number }
export const normalizeReviewName = (name: string) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('fr-FR');

export function validateAttendanceReviewFilters(input: { from: unknown; to: unknown; type?: unknown; query?: unknown; page?: unknown }, today: string): AttendanceReviewFilters {
  if (typeof input.from !== 'string' || typeof input.to !== 'string' || !isValidISODate(input.from) || !isValidISODate(input.to)
    || input.to < input.from || diffDays(input.from, input.to) > 30 || input.to > today) throw new AttendanceError('review_period', 'Choisissez une période de 1 à 31 jours, terminée au plus tard aujourd’hui.');
  const type = input.type ?? 'ALL';
  if (typeof type !== 'string' || (type !== 'ALL' && !(ATTENDANCE_REVIEW_TYPES as readonly string[]).includes(type))) throw new AttendanceError('review_filter', 'Choisissez un motif de vérification proposé.');
  const query = input.query ?? '';
  if (typeof query !== 'string' || query.length > 100) throw new AttendanceError('review_search', 'Limitez la recherche à 100 caractères.');
  const page = input.page === undefined ? 1 : typeof input.page === 'number' ? input.page : typeof input.page === 'string' && /^[1-9]\d*$/.test(input.page) ? Number(input.page) : NaN;
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000) throw new AttendanceError('review_page', 'Choisissez une page comprise entre 1 et 1 000.');
  return { from: input.from, to: input.to, type: type as AttendanceReviewFilters['type'], query: query.trim(), page };
}

/** Signaux de vérification, jamais preuve d'une absence physique ou règle de paie. */
export function reviewAttendanceDay(input: {
  userId: string; name: string; workDate: string; timeZone: string; now: number; points: readonly AttendancePoint[];
  expectedMinutes: number | null; source: 'published_planning' | 'none'; plannedEndAt: number | null; publishedServiceActive: boolean;
  policy: { attendanceEnabled: boolean; webClockEnabled: boolean; workDayStartMinutes: number; attendanceToleranceMinutes: number } | null;
  pendingCorrections: number; corrected: boolean; approvalCurrent: boolean; previousApproval: boolean; sourceError?: boolean;
  markers?: readonly AttendanceMarker[];
}): AttendanceReviewRow | null {
  const row: AttendanceReviewRow = { userId: input.userId, name: input.name, workDate: input.workDate, timeZone: input.timeZone, type: 'SOURCE_ERROR',
    expectedMinutes: input.expectedMinutes, workedMilliseconds: null, deltaMinutes: null, toleranceMinutes: input.policy?.attendanceToleranceMinutes ?? 0,
    pendingCorrections: input.pendingCorrections, corrected: input.corrected, previousApproval: input.previousApproval, source: input.source,
    markers: input.sourceError ? [] : [...(input.markers ?? [])] };
  if (input.pendingCorrections > 0) return { ...row, type: 'PENDING_CORRECTION' };
  if (input.approvalCurrent) return null;
  if (input.sourceError) return row;
  let analysis: ReturnType<typeof analyzeAttendance>;
  try { analysis = analyzeAttendance(input.points, { closedDay: true }); }
  catch (error) { if (!(error instanceof AttendanceError)) throw error; return row; }
  row.workedMilliseconds = analysis.workedMilliseconds;
  const currentDay = attendanceWorkDate(input.now, input.timeZone, input.policy?.workDayStartMinutes ?? 0);
  const periodEnded = input.plannedEndAt !== null ? input.plannedEndAt <= input.now : input.workDate < currentDay;
  if (analysis.anomalies.some((item) => item.code === 'unexpected_event')) return { ...row, type: 'INCOMPLETE' };
  if (analysis.state !== 'OUTSIDE') {
    if (input.publishedServiceActive || !periodEnded) return null;
    // Seuls les segments terminés sont totalisés ; aucune durée ouverte n'est extrapolée.
    return { ...row, type: 'OPEN_SESSION' };
  }
  // Sortie oubliée puis pointée plus tard : la durée suffit à signaler, prévu connu ou non.
  if (analysis.workedMilliseconds > ATTENDANCE_LONG_SESSION_MINUTES * 60_000) return { ...row, type: 'LONG_SESSION' };
  if (!periodEnded || input.publishedServiceActive) return null;
  if (!input.points.length && !input.corrected && (!input.policy?.attendanceEnabled || !input.policy.webClockEnabled)) return null;
  const variance = attendanceVariance({ expectedMinutes: input.expectedMinutes, workedMilliseconds: analysis.workedMilliseconds,
    toleranceMinutes: row.toleranceMinutes, complete: analysis.complete, pointCount: input.points.length });
  row.deltaMinutes = variance.deltaMinutes;
  if (variance.status === 'MISSING' && !input.corrected) return { ...row, type: 'NO_PUNCH' };
  // Une réalisation explicitement corrigée à zéro est connue ; ce n'est pas une entrée manquante.
  if (variance.status === 'MISSING' && input.corrected && Math.abs(variance.deltaMinutes!) <= row.toleranceMinutes) return null;
  if (variance.status === 'SHORT' || variance.status === 'EXCESS' || (variance.status === 'MISSING' && input.corrected)) return { ...row, type: 'DURATION_VARIANCE' };
  // Repères seuls : la journée reste validable, la file la présente simplement.
  return row.markers.length ? { ...row, type: 'WORKING_TIME' } : null;
}

export function paginateAttendanceReview(rows: readonly AttendanceReviewRow[], filters: AttendanceReviewFilters) {
  const search = normalizeReviewName(filters.query);
  const searched = rows.filter((row) => normalizeReviewName(row.name).includes(search));
  const counts = Object.fromEntries(ATTENDANCE_REVIEW_TYPES.map((type) => [type, searched.filter((row) => row.type === type).length])) as Record<AttendanceReviewType, number>;
  const filtered = searched.filter((row) => filters.type === 'ALL' || row.type === filters.type).sort((a, b) =>
    ATTENDANCE_REVIEW_TYPES.indexOf(a.type) - ATTENDANCE_REVIEW_TYPES.indexOf(b.type) || a.workDate.localeCompare(b.workDate) || a.name.localeCompare(b.name, 'fr') || a.userId.localeCompare(b.userId));
  const pageSize = 20;
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.min(filters.page, pages);
  return { rows: filtered.slice((page - 1) * pageSize, page * pageSize), total: filtered.length, searchedTotal: searched.length, counts, page, pages, pageSize };
}
