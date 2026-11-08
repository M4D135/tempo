import { createHash } from 'node:crypto';
import { addDays, eachDay } from '@/lib/dates';
import { civilTimeToInstant } from '@/lib/shift-time';
import { requestCoversHalf, type PresenceRequest } from '@/server/domain/presence';
import { parsePlannedBreaks, teamShiftMinutes, teamShiftWorkingIntervals } from '@/server/domain/team-planning';

export const expectedWindowSource = { id: true, version: true, startDate: true, endDate: true, configVersion: true, settingsSnapshot: true, publishedAt: true } as const;
export interface ExpectedWindowSource {
  id: string; version: number; startDate: string; endDate: string; configVersion: number; settingsSnapshot: unknown; publishedAt: Date | null;
}
export interface ExpectedShiftSource {
  id: string; version: number; draft: ExpectedWindowSource; date: string; slotCode: string; positionCode: string;
  startMinute: number; endMinute: number; endDayOffset: number; breakMinutes: number; timeZone: string;
  startsAt: Date; endsAt: Date; requiredSkillIds: unknown; plannedBreaks?: unknown;
}
export interface ExpectedRequestSource extends PresenceRequest { id: string; version: number }

function canonical(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)]));
  return value;
}
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const compareId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const windowSource = (window: ExpectedWindowSource) => ({ id: window.id, version: window.version, startDate: window.startDate, endDate: window.endDate,
  configVersion: window.configVersion, settingsSnapshot: window.settingsSnapshot, publishedAt: window.publishedAt });

/** Calcul sans accès aux données, partagé par le détail journalier et les lectures
 * en lots. Projection stricte et format d'empreinte conservé pour l'historique. */
export function calculateExpectedAttendance(input: {
  organizationId: string; teamId: string; userId: string; workDate: string;
  window: ExpectedWindowSource | null; shifts: readonly ExpectedShiftSource[]; requests: readonly ExpectedRequestSource[];
}) {
  const sourceContext = { version: 1, organizationId: input.organizationId, teamId: input.teamId, userId: input.userId, workDate: input.workDate,
    window: input.window ? windowSource(input.window) : null };
  if (!input.window) return { expectedMinutes: null, source: 'none' as const, sourceFingerprint: fingerprint(sourceContext) };
  const shifts = input.shifts.map((s) => ({ id: s.id, version: s.version, draft: windowSource(s.draft), date: s.date, slotCode: s.slotCode,
    positionCode: s.positionCode, startMinute: s.startMinute, endMinute: s.endMinute, endDayOffset: s.endDayOffset, breakMinutes: s.breakMinutes,
    timeZone: s.timeZone, startsAt: s.startsAt, endsAt: s.endsAt, requiredSkillIds: s.requiredSkillIds, ...(parsePlannedBreaks(s.plannedBreaks).length ? { plannedBreaks: parsePlannedBreaks(s.plannedBreaks) } : {}) })).sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime() || compareId(a, b));
  const requests = input.requests.map((r) => ({ id: r.id, version: r.version, status: r.status, startDate: r.startDate, endDate: r.endDate, startPart: r.startPart, endPart: r.endPart })).sort(compareId);
  const contributing = new Set<string>();
  let expectedMinutes = 0;
  for (const shift of shifts) {
    const net = teamShiftMinutes(shift);
    const gross = (shift.endsAt.getTime() - shift.startsAt.getTime()) / 60_000;
    const working = shift.plannedBreaks?.length ? teamShiftWorkingIntervals({ ...shift, teamId: input.teamId, userId: input.userId, requiredSkillIds: [] }) : null;
    let absent = 0;
    for (const date of eachDay(shift.date, addDays(shift.date, shift.endDayOffset))) for (const half of ['MORNING', 'AFTERNOON'] as const) {
      const matching = requests.filter((request) => requestCoversHalf(request, date, half));
      if (!matching.length) continue;
      const from = civilTimeToInstant(date, half === 'MORNING' ? 0 : 720, shift.timeZone).getTime();
      const to = civilTimeToInstant(half === 'MORNING' ? date : addDays(date, 1), half === 'MORNING' ? 720 : 0, shift.timeZone).getTime();
      const overlap = working ? working.reduce((sum, interval) => sum + Math.max(0, Math.min(to / 60000, interval.end) - Math.max(from / 60000, interval.start)), 0) : Math.max(0, Math.min(to, shift.endsAt.getTime()) - Math.max(from, shift.startsAt.getTime())) / 60_000;
      absent += overlap;
      if (overlap > 0) for (const request of matching) contributing.add(request.id);
    }
    expectedMinutes += working ? Math.max(0, net - absent) : net * Math.max(0, gross - absent) / gross;
  }
  const sourceFingerprint = fingerprint({ ...sourceContext, shifts, requests: requests.filter((r) => contributing.has(r.id)) });
  return { expectedMinutes, source: 'published_planning' as const, plannedStartAt: shifts[0]?.startsAt, plannedEndAt: shifts.at(-1)?.endsAt, sourceFingerprint };
}
