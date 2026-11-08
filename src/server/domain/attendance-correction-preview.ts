import { addDays, diffDays, eachDay, todayISO } from '@/lib/dates';
import { civilTimeToInstant } from '@/lib/shift-time';
import { analyzeAttendance, allowedAttendanceKinds, type AttendancePoint, type AttendanceState } from './attendance';

/** Repère visuel 22 h–6 h, sans qualification réglementaire ni règle de paie. */
export function attendanceCorrectionMetrics(points: readonly AttendancePoint[], timeZone: string) {
  const analysis = analyzeAttendance(points);
  let state: AttendanceState = 'OUTSIDE'; let start: number | null = null; let nightMilliseconds = 0;
  for (const point of analysis.points) {
    if (!allowedAttendanceKinds(state).includes(point.kind)) continue;
    if (state === 'WORKING' && start !== null && (point.kind === 'BREAK_START' || point.kind === 'OUT')) {
      // Les segments incomplets restent exclus, comme dans le détail journalier.
      if (diffDays(todayISO(timeZone, new Date(start)), todayISO(timeZone, new Date(point.at))) > 3) return { workedMilliseconds: analysis.workedMilliseconds, breakMilliseconds: analysis.breakMilliseconds, nightMilliseconds: null, complete: analysis.complete };
      for (const date of eachDay(addDays(todayISO(timeZone, new Date(start)), -1), todayISO(timeZone, new Date(point.at)))) {
        const from = civilTimeToInstant(date, 22 * 60, timeZone).getTime();
        const to = civilTimeToInstant(addDays(date, 1), 6 * 60, timeZone).getTime();
        nightMilliseconds += Math.max(0, Math.min(point.at, to) - Math.max(start, from));
      }
    }
    state = point.kind === 'IN' || point.kind === 'BREAK_END' ? 'WORKING' : point.kind === 'BREAK_START' ? 'BREAK' : 'OUTSIDE';
    start = state === 'WORKING' ? point.at : null;
  }
  return { workedMilliseconds: analysis.workedMilliseconds, breakMilliseconds: analysis.breakMilliseconds, nightMilliseconds, complete: analysis.complete };
}

export function attendanceWallFields(at: number, timeZone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(at).filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
  const milliseconds = String(new Date(at).getUTCMilliseconds()).padStart(3, '0');
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}.${milliseconds}` };
}

export function attendanceWallInstant(date: string, time: string, timeZone: string) {
  const match = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(time);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59 || Number(match[3] ?? 0) > 59) throw new Error('Renseignez une heure valide pour chaque événement.');
  return civilTimeToInstant(date, Number(match[1]) * 60 + Number(match[2]), timeZone).getTime() + Number(match[3] ?? 0) * 1000 + Number((match[4] ?? '').padEnd(3, '0'));
}
