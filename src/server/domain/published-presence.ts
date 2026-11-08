import { addDays } from '@/lib/dates';
import type { PresenceHalf } from './presence';

export interface PublishedPresence {
  shiftIndex?: ReadonlySet<string>;
  windows: readonly { teamId: string; startDate: string; endDate: string }[];
  shifts: readonly {
    teamId: string; userId: string; date: string;
    startMinute: number; endMinute: number; endDayOffset: number;
  }[];
}

export function indexPublishedPresence(planning: PublishedPresence): PublishedPresence {
  const shiftIndex = new Set<string>();
  for (const shift of planning.shifts) {
    for (let day = 0; day <= shift.endDayOffset; day++) {
      for (const half of ['MORNING', 'AFTERNOON'] as const) {
        const from = day * 1440 + (half === 'MORNING' ? 0 : 720);
        if (shift.startMinute < from + 720 && shift.endMinute + shift.endDayOffset * 1440 > from) {
          shiftIndex.add(`${shift.teamId}:${shift.userId}:${addDays(shift.date, day)}:${half}`);
        }
      }
    }
  }
  return { ...planning, shiftIndex };
}

/** Projection de présence civile, distincte du décompte de congés en jours.
 * Un service de nuit occupe les deux dates qu'il traverse. Une plage publiée
 * sans créneau signifie repos ; hors publication, le rythme habituel s'applique.
 */
export function publishedScheduledHalf(
  planning: PublishedPresence | undefined,
  teamIds: ReadonlySet<string>, userId: string, date: string, half: PresenceHalf,
): boolean | undefined {
  if (!planning) return undefined;
  const from = half === 'MORNING' ? 0 : 720;
  const to = half === 'MORNING' ? 720 : 1440;
  const present = planning.shiftIndex
    ? [...teamIds].some((teamId) => planning.shiftIndex!.has(`${teamId}:${userId}:${date}:${half}`))
    : planning.shifts.some((shift) => {
    if (shift.userId !== userId || !teamIds.has(shift.teamId)) return false;
    const dayOffset = shift.date === date ? 0 : addDays(shift.date, 1) === date ? 1440 : null;
    return dayOffset !== null && shift.startMinute < dayOffset + to
      && shift.endMinute + shift.endDayOffset * 1440 > dayOffset + from;
  });
  if (present) return true;
  if (teamIds.size > 0 && [...teamIds].every((teamId) => planning.windows.some((window) => window.teamId === teamId
    && window.startDate <= date && window.endDate >= date))) return false;
  return undefined;
}
