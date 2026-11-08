import { describe, expect, it } from 'vitest';
import { defaultTeamPlanningSettings, generateTeamPlanning, parseTeamPlanningSettings, type PlanningMember } from '@/server/domain/team-planning';
import { defaultSchedule } from '@/server/domain/duration';
import { availablePlanningCapacityMinutes, equityWindowStart, normalizeShiftBurden, planningCapacityMinutes, validateEquityRange } from '@/server/domain/shift-equity';
import { addDays } from '@/lib/dates';
const start = '2030-04-08';
const member: PlanningMember = { id: 'p', primaryTeamId: 't', memberships: [], schedule: defaultSchedule(), holidays: new Set(), requests: [], skillIds: [] };
const settings = defaultTeamPlanningSettings(start);
const input = { teamId: 't', start, end: addDays(start, 4), member, assignments: [], revisions: [{ version: 1, effectiveFrom: start, settings }] };
describe('équité proportionnée au rythme', () => {
  // Constat G7 : une période qui commence avant le paramétrage ou l'affectation
  // est raccourcie, au lieu de rendre la capacité inconnue.
  it('borne la fenêtre au premier paramétrage puis à la première affectation du cycle', () => {
    const early = { ...input, start: addDays(start, -90), end: addDays(start, 4) };
    expect(planningCapacityMinutes(early)).toBeNull();
    expect(equityWindowStart(early)).toBe(start);
    expect(planningCapacityMinutes({ ...early, start: equityWindowStart(early)! })).toBe(2100);
    const cycleSettings = { ...settings, mode: 'CYCLE' as const, namedCycles: [{ code: 'SHORT', label: 'Court', anchorDate: start, days: ['AM', null] }] };
    const revisions = [{ version: 1, effectiveFrom: start, settings: cycleSettings }];
    expect(equityWindowStart({ ...early, revisions })).toBeNull();
    expect(equityWindowStart({ ...early, revisions, assignments: [{ userId: 'p', startDate: addDays(start, 2), endDate: null, cycleCode: 'SHORT', offset: 0, positionCode: 'GENERAL' }] })).toBe(addDays(start, 2));
    expect(equityWindowStart({ ...early, end: addDays(start, -1) })).toBeNull();
  });

  it('compare le bureau entier et les seules matinées selon leurs heures prévues', () => {
    const full = planningCapacityMinutes(input);
    const half = planningCapacityMinutes({ ...input, member: { ...member, schedule: defaultSchedule().map((day) => ({ ...day, afternoonWorking: false })) } });
    expect(full).toBe(2100); expect(half).toBe(900);
    expect(normalizeShiftBurden({ minutes: 2100, nights: 0, weekends: 0 }, full).loadRatio).toBe(1);
    expect(normalizeShiftBurden({ minutes: 900, nights: 0, weekends: 0 }, half).loadRatio).toBe(1);
  });
  it('retire férié et absence confirmée du rythme de référence', () => {
    expect(planningCapacityMinutes({ ...input, member: { ...member, holidays: new Set([start]), requests: [{ startDate: addDays(start, 1), endDate: addDays(start, 1), startPart: 'FULL', endPart: 'FULL', status: 'APPROVED' }] } })).toBe(1260);
  });
  it('utilise le cycle choisi dans l’affectation et conserve un rythme inconnu', () => {
    const cycleSettings = { ...settings, mode: 'CYCLE' as const, namedCycles: [{ code: 'SHORT', label: 'Court', anchorDate: start, days: ['AM', null] }] };
    const revisions = [{ version: 1, effectiveFrom: start, settings: cycleSettings }];
    expect(planningCapacityMinutes({ ...input, revisions })).toBeNull();
    expect(planningCapacityMinutes({ ...input, revisions, assignments: [{ userId: 'p', startDate: start, endDate: null, cycleCode: 'SHORT', offset: 0, positionCode: 'GENERAL' }] })).toBe(540);
    expect(normalizeShiftBurden({ minutes: 420, nights: 1, weekends: 1 }, null)).toMatchObject({ loadRatio: null, nightsPer100Hours: null });
  });
  it('accepte une année de lecture sans agrandir la période des brouillons', () => {
    expect(() => validateEquityRange(start, addDays(start, 365))).not.toThrow();
    expect(() => validateEquityRange(start, addDays(start, 366))).toThrow('366 jours');
    expect(planningCapacityMinutes({ ...input, end: addDays(start, 365) })).toBeGreaterThan(100000);
  });
  it('ne retire que l’intersection d’une absence partielle avec une nuit, sans compter deux fois une absence', () => {
    const config = { ...settings, mode: 'CYCLE' as const, slots: [{ code: 'N', label: 'Nuit', startMinute: 1320, endMinute: 360, endDayOffset: 1 as const, breakMinutes: 0 }], cycle: { anchorDate: start, days: ['N'] } };
    const night = generateTeamPlanning({ teamId: 't', start, end: start, settings: config, members: [member], assignments: [{ userId: 'p', startDate: start, endDate: null, offset: 0, positionCode: 'GENERAL' }] })[0];
    const absence = { startDate: start, endDate: start, startPart: 'AFTERNOON' as const, endPart: 'AFTERNOON' as const, status: 'APPROVED' };
    expect(availablePlanningCapacityMinutes(night, [absence, absence])).toBe(360);
    expect(availablePlanningCapacityMinutes({ ...night, breakMinutes: 30, plannedBreaks: [{ startMinute: 1380, dayOffset: 0, durationMinutes: 30 }] }, [absence])).toBe(360);
    expect(availablePlanningCapacityMinutes({ ...night, breakMinutes: 30, plannedBreaks: [{ startMinute: 180, dayOffset: 1, durationMinutes: 30 }] }, [absence])).toBe(330);
    expect(availablePlanningCapacityMinutes({ ...night, breakMinutes: 30 }, [absence])).toBe(337.5);
    expect(availablePlanningCapacityMinutes(night, [{ ...absence, status: 'PENDING' }])).toBe(480);
  });

  it('rend une capacité inconnue plutôt qu’une erreur de fuseau', () => {
    const invalid = { ...settings, timezone: 'Mars/Paris' };
    expect(planningCapacityMinutes({ ...input, revisions: [{ version: 1, effectiveFrom: start, settings: invalid }] })).toBeNull();
  });
  it('compte la nuit du changement d’heure en durée réelle, pause positionnée comprise', () => {
    const dstSettings = parseTeamPlanningSettings({ mode: 'CYCLE', timezone: 'Europe/Paris', slots: [{ code: 'N', label: 'Nuit', startMinute: 1260, endMinute: 300, endDayOffset: 1, breakMinutes: 30, plannedBreaks: [{ startMinute: 120, dayOffset: 1, durationMinutes: 30 }] }], positions: [{ code: 'GENERAL', label: 'Poste', skillIds: [], minimumBySlot: { N: 1 } }], cycle: { anchorDate: '2026-10-24', days: ['N'] }, respectHolidays: false, coverageWeekdays: [1, 2, 3, 4, 5, 6, 7], coverageMode: 'WARN', minRestMinutes: 660, maxWeekMinutes: 2880 });
    expect(planningCapacityMinutes({ teamId: 't', start: '2026-10-24', end: '2026-10-24', member, assignments: [{ userId: 'p', startDate: '2026-10-24', endDate: null, offset: 0, positionCode: 'GENERAL' }], revisions: [{ version: 1, effectiveFrom: '2026-10-24', settings: dstSettings }] })).toBe(510);
  });
});
