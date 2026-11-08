import { isValidISODate } from '@/lib/dates';
import { AttendanceError, type AttendanceKind } from '@/server/domain/attendance';
import { resolveAttendancePoints } from '@/server/domain/attendance-sources';
import { attendanceWorkingTimeGuides, type AttendanceMarker } from '@/server/domain/attendance-working-time';

export interface WorkingTimePunch { id: string; userId: string; workDate: string; kind: AttendanceKind; occurredAt: Date; recordedAt: Date }
export interface WorkingTimeCorrection { userId: string; workDate: string; status: string; proposedPunches: unknown; reviewedAt: Date | null }
export const workingTimeDayKey = (row: { userId: string; workDate: string }) => `${row.userId}:${row.workDate}`;

/**
 * Repères de durée du travail (constat R2), par personne et par journée, à
 * partir des pointages déjà lus et bornés par l'appelant (organisation,
 * équipe, période). Les corrections arrivent de la plus récemment validée à
 * la plus ancienne. Une journée illisible est laissée de côté : un contexte
 * incomplet ne produit jamais de repère supplémentaire.
 */
export function workingTimeMarkers(punches: readonly WorkingTimePunch[], corrections: readonly WorkingTimeCorrection[]) {
  const rawByDay = new Map<string, WorkingTimePunch[]>();
  for (const punch of new Map(punches.map((item) => [item.id, item])).values()) {
    const list = rawByDay.get(workingTimeDayKey(punch)) ?? []; list.push(punch); rawByDay.set(workingTimeDayKey(punch), list);
  }
  const approvedByDay = new Map<string, WorkingTimeCorrection>();
  for (const correction of corrections) {
    if (correction.status === 'APPROVED' && correction.reviewedAt && !approvedByDay.has(workingTimeDayKey(correction))) approvedByDay.set(workingTimeDayKey(correction), correction);
  }
  const days = new Map<string, Array<{ workDate: string; points: ReturnType<typeof resolveAttendancePoints> }>>();
  for (const key of new Set([...rawByDay.keys(), ...approvedByDay.keys()])) {
    const dayRaw = (rawByDay.get(key) ?? []).sort((left, right) => left.occurredAt.getTime() - right.occurredAt.getTime() || left.id.localeCompare(right.id));
    const approved = approvedByDay.get(key);
    const { userId, workDate } = dayRaw[0] ?? approved!;
    if (dayRaw.length > 512 || !isValidISODate(workDate)) continue;
    try {
      const points = resolveAttendancePoints(dayRaw.map((point) => ({ id: point.id, kind: point.kind, at: point.occurredAt.getTime(), recordedAt: point.recordedAt.getTime() })),
        approved ? { proposedPunches: approved.proposedPunches, reviewedAt: approved.reviewedAt!.getTime() } : null);
      const list = days.get(userId) ?? []; list.push({ workDate, points }); days.set(userId, list);
    } catch (error) { if (!(error instanceof AttendanceError)) throw error; }
  }
  const markers = new Map<string, AttendanceMarker[]>();
  for (const [userId, list] of days) {
    try {
      for (const [workDate, result] of attendanceWorkingTimeGuides(list)) if (result.markers.length) markers.set(workingTimeDayKey({ userId, workDate }), result.markers);
    } catch (error) { if (!(error instanceof AttendanceError)) throw error; }
  }
  return markers;
}
