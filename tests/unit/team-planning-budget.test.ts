// Constat G1 : budget de calcul d'une simulation, hors de tout verrou.
import { describe, expect, it } from 'vitest';
import { defaultTeamPlanningSettings, generateTeamPlanning, simulateTeamPlanning, type PlanningMember } from '@/server/domain/team-planning';
import { addDays } from '@/lib/dates';

describe('budget de simulation du planning', () => {
  it('simule 3 720 services en moins d’une seconde de CPU', () => {
    const start = '2030-04-01'; const end = addDays(start, 61);
    const settings = { ...defaultTeamPlanningSettings(start, 'Europe/Paris'), mode: 'CYCLE' as const, respectHolidays: false, coverageWeekdays: [1, 2, 3, 4, 5, 6, 7],
      slots: [{ code: 'M', label: 'Matin', startMinute: 360, endMinute: 840, endDayOffset: 0 as const, breakMinutes: 30 }],
      positions: [{ code: 'GENERAL', label: 'Poste', skillIds: [], minimumBySlot: { M: 1 } }], cycle: { anchorDate: start, days: ['M'] } };
    const members: PlanningMember[] = Array.from({ length: 60 }, (_, index) => ({ id: `m${index}`, primaryTeamId: 't', memberships: [], schedule: null, holidays: new Set(), requests: [], skillIds: [] }));
    const revisions = [{ version: 1, effectiveFrom: start, settings }];
    const shifts = generateTeamPlanning({ teamId: 't', start, end, settings, revisions, members, assignments: members.map((member) => ({ userId: member.id, startDate: start, endDate: null, offset: 0, positionCode: 'GENERAL' })) });
    expect(shifts).toHaveLength(3720);
    const before = process.cpuUsage();
    const result = simulateTeamPlanning({ teamId: 't', start, end, settings, revisions, members, shifts });
    const used = process.cpuUsage(before);
    expect(result.shiftCount).toBe(3720);
    expect((used.user + used.system) / 1000).toBeLessThan(1000);
  });
});
