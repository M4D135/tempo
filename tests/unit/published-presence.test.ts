import { describe, expect, it } from 'vitest';
import { indexPublishedPresence, publishedScheduledHalf, type PublishedPresence } from '@/server/domain/published-presence';
import { classifyPresenceHalf, summarizePresenceHalf } from '@/server/domain/presence';
import { classifyPilotageHalf, type PilotageMember } from '@/server/domain/pilotage-presence';
import { simulateCoverage } from '@/server/domain/coverage';
import { defaultSchedule } from '@/server/domain/duration';

const planning: PublishedPresence = {
  windows: [{ teamId: 'night', startDate: '2026-09-05', endDate: '2026-09-08' }],
  shifts: [{ teamId: 'night', userId: 'a', date: '2026-09-05', startMinute: 1320, endMinute: 360, endDayOffset: 1 }],
};
const teamIds = new Set(['night']);
const scheduled = (date: string, half: 'MORNING' | 'AFTERNOON') => publishedScheduledHalf(planning, teamIds, 'a', date, half);

describe('présence unifiée sur le planning publié', () => {
  it('rattache une nuit aux deux dates civiles sans remplir leurs autres demi-journées', () => {
    expect(scheduled('2026-09-05', 'MORNING')).toBe(false);
    expect(scheduled('2026-09-05', 'AFTERNOON')).toBe(true);
    expect(scheduled('2026-09-06', 'MORNING')).toBe(true);
    expect(scheduled('2026-09-06', 'AFTERNOON')).toBe(false);
  });
  it('indexe une année sans modifier les réponses de la projection directe', () => {
    for (const date of ['2026-09-05', '2026-09-06', '2026-09-07', '2026-09-09']) {
      for (const half of ['MORNING', 'AFTERNOON'] as const) {
        expect(publishedScheduledHalf(indexPublishedPresence(planning), teamIds, 'a', date, half)).toBe(scheduled(date, half));
      }
    }
  });
  it('distingue repos publié et dates encore sans planning', () => {
    expect(scheduled('2026-09-07', 'MORNING')).toBe(false);
    expect(scheduled('2026-09-09', 'MORNING')).toBeUndefined();
    expect(publishedScheduledHalf(planning, new Set(['other']), 'a', '2026-09-07', 'MORNING')).toBeUndefined();
    expect(publishedScheduledHalf(planning, teamIds, 'other', '2026-09-06', 'MORNING')).toBe(false);
  });
  it('conserve le rythme de l’autre équipe lorsque seule une équipe publie un repos', () => {
    expect(publishedScheduledHalf(planning, new Set(['night', 'office']), 'a', '2026-09-07', 'MORNING')).toBeUndefined();
    expect(publishedScheduledHalf(planning, new Set(), 'a', '2026-09-07', 'MORNING')).toBeUndefined();
    const both = { ...planning, windows: [...planning.windows, { teamId: 'office', startDate: '2026-09-07', endDate: '2026-09-07' }] };
    expect(publishedScheduledHalf(both, new Set(['night', 'office']), 'a', '2026-09-07', 'MORNING')).toBe(false);
  });
  it('ne transforme pas une fin exactement à midi en présence l’après-midi', () => {
    const noon = { ...planning, shifts: [{ ...planning.shifts[0], endMinute: 720 }] };
    expect(publishedScheduledHalf(noon, teamIds, 'a', '2026-09-06', 'AFTERNOON')).toBe(false);
  });
  it('respecte un dimanche ou férié explicitement travaillé et ses absences', () => {
    const input = { schedule: null, requests: [], date: '2026-09-06', half: 'MORNING' as const, nonWorking: true, scheduled: scheduled('2026-09-06', 'MORNING') };
    expect(classifyPresenceHalf(input)).toBe('present');
    expect(classifyPresenceHalf({ ...input, requests: [{ startDate: input.date, endDate: input.date, startPart: 'MORNING', endPart: 'MORNING', status: 'APPROVED' }] })).toBe('away');
    expect(classifyPresenceHalf({ ...input, scheduled: undefined })).toBe('not_scheduled');
  });
  it('partage les compteurs du calendrier et garde les repos publiés', () => {
    const member = { activeStart: '2026-09-01', activeEnd: '2026-09-30', schedule: null, requests: [],
      plannedHalves: { '2026-09-06': { MORNING: true }, '2026-09-07': { MORNING: false } } };
    expect(summarizePresenceHalf({ members: [member], date: '2026-09-06', half: 'MORNING' }).scheduled).toBe(1);
    expect(summarizePresenceHalf({ members: [member], date: '2026-09-07', half: 'MORNING' }).scheduled).toBe(0);
  });
  it('applique le même planning au pilotage sans étendre un rattachement', () => {
    const member: PilotageMember = { id: 'a', primaryTeamId: null,
      memberships: [{ teamId: 'night', startDate: '2026-09-01', endDate: '2026-09-06' }], schedule: null, requests: [], holidays: new Set(), publishedPlanning: planning };
    expect(classifyPilotageHalf(member, teamIds, '2026-09-06', 'MORNING')).toBe('present');
    expect(classifyPilotageHalf(member, teamIds, '2026-09-06', 'AFTERNOON')).toBe('not_scheduled');
    expect(classifyPilotageHalf(member, teamIds, '2026-09-07', 'MORNING')).toBe('outside_membership');
  });

  it('vérifie la couverture d’une absence le dimanche travaillé publié', () => {
    const date = '2026-09-06';
    const result = simulateCoverage({ startDate: date, endDate: date, requesterId: 'a', requesterStartPart: 'MORNING', requesterEndPart: 'MORNING',
      members: [{ id: 'a', displayName: 'Collaborateur', schedule: defaultSchedule(), absences: [],
        plannedHalves: { [date]: { MORNING: true, AFTERNOON: false } } }],
      team: { name: 'Nuit', minimumAvailable: 1, mode: 'BLOCK' }, skills: [], sensitivePeriods: [] });
    expect(result.blocked).toBe(true);
    expect(result.days.find((day) => day.part === 'MORNING')).toMatchObject({ scheduled: 1, available: 0 });
  });
});
