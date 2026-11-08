import { describe, expect, it } from 'vitest';
import { resolveDraftShiftTiming } from '@/server/domain/team-planning-edit';
import { parseTeamPlanningSettings, type TeamPlanningSettings } from '@/server/domain/team-planning';

const settings: TeamPlanningSettings = parseTeamPlanningSettings({
  mode: 'CYCLE', timezone: 'Europe/Paris',
  slots: [{ code: 'N', label: 'Nuit', startMinute: 1260, endMinute: 300, endDayOffset: 1, breakMinutes: 30, plannedBreaks: [{ startMinute: 120, dayOffset: 1, durationMinutes: 30 }] }],
  positions: [{ code: 'P', label: 'Poste', skillIds: [], minimumBySlot: { N: 1 } }],
  cycle: { anchorDate: '2026-10-24', days: ['N'] }, respectHolidays: false, coverageWeekdays: [1, 2, 3, 4, 5, 6, 7], coverageMode: 'WARN', minRestMinutes: 660, maxWeekMinutes: 2880,
});
const slot = settings.slots[0];

describe('timing d’un service de brouillon', () => {
  it('réaffecte un service généré dont la pause tombe dans une heure doublée', () => {
    const timing = { startMinute: slot.startMinute, endMinute: slot.endMinute, endDayOffset: slot.endDayOffset, breakMinutes: slot.breakMinutes, plannedBreaks: slot.plannedBreaks ? [...slot.plannedBreaks] : undefined };
    expect(() => resolveDraftShiftTiming(settings, slot, '2026-10-24')).not.toThrow();
    expect(() => resolveDraftShiftTiming(settings, slot, '2026-10-24', timing)).not.toThrow();
  });
  it('refuse toujours un horaire civil ambigu personnalisé', () => {
    expect(() => resolveDraftShiftTiming(settings, slot, '2026-10-25', { startMinute: 150, endMinute: 360, endDayOffset: 0, breakMinutes: 0 })).toThrow(expect.objectContaining({ code: 'ambiguous_shift_time' }));
  });
});
