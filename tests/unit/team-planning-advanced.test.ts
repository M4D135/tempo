import { describe, expect, it } from 'vitest';
import { addDays } from '@/lib/dates';
import { civilTimeToInstant } from '@/lib/shift-time';
import { defaultTeamPlanningSettings, generateTeamPlanning, parsePlannedBreaks, parseTeamPlanningSettings, planningCycle, simulateTeamPlanning, teamShiftMinutes, teamShiftWorkingIntervals,
  planningShiftDstAdjustments, type PlanningCoverageOverride, type PlanningMember, type PlanningShift, type TeamPlanningSettings } from '@/server/domain/team-planning';
import { resolveDraftShiftTiming } from '@/server/domain/team-planning-edit';
import { normalizeRotationApplication, rotationApplicationOffset } from '@/server/domain/team-rotation-groups';

const date = '2030-04-08';
const person = (id = 'p'): PlanningMember => ({ id, primaryTeamId: 'team', memberships: [], schedule: null, holidays: new Set(), requests: [], skillIds: [] });
const settings = (): TeamPlanningSettings => ({ ...defaultTeamPlanningSettings(date), mode: 'CYCLE', respectHolidays: false, coverageMode: 'BLOCK',
  slots: [{ code: 'DAY', label: 'Journée', startMinute: 540, endMinute: 1020, endDayOffset: 0, breakMinutes: 0 }, { code: 'NIGHT', label: 'Nuit', startMinute: 1320, endMinute: 360, endDayOffset: 1, breakMinutes: 0 }],
  positions: [{ code: 'P', label: 'Poste', skillIds: [], minimumBySlot: { DAY: 1, NIGHT: 0 } }],
  cycle: { anchorDate: date, days: ['DAY', null] }, minRestMinutes: 0 });
const assignment = (userId = 'p') => ({ userId, startDate: date, endDate: null, offset: 0, positionCode: 'P' });
function service(patch: Partial<PlanningShift> = {}): PlanningShift {
  const shift = { id: 's', teamId: 'team', userId: 'p', date, slotCode: 'DAY', positionCode: 'P', startMinute: 540, endMinute: 1020, endDayOffset: 0,
    breakMinutes: 0, requiredSkillIds: [], timeZone: 'Europe/Paris', ...patch };
  return { ...shift, startsAt: patch.startsAt ?? civilTimeToInstant(shift.date, shift.startMinute, shift.timeZone), endsAt: patch.endsAt ?? civilTimeToInstant(addDays(shift.date, shift.endDayOffset), shift.endMinute, shift.timeZone) };
}
const override = (patch: Partial<PlanningCoverageOverride> = {}): PlanningCoverageOverride => ({ id: 'need', startDate: date, endDate: date, slotCode: 'DAY', positionCode: 'P', required: 1, ...patch });
const simulate = (shifts: PlanningShift[], config = settings(), members = [person()], asOf?: Date) => simulateTeamPlanning({ teamId: 'team', start: date, end: date, settings: config, shifts, members, asOf });

describe('cycles nommés et révisions', () => {
  it('préserve exactement les anciens paramètres et leur cycle par défaut', () => {
    const config = defaultTeamPlanningSettings(date);
    expect(parseTeamPlanningSettings(config)).toEqual(config);
    expect(planningCycle(config)).toBe(config.cycle);
    expect(planningCycle(config, null)).toBe(config.cycle);
    expect(() => planningCycle(config, '')).toThrow(expect.objectContaining({ code: 'unknown_cycle' }));
  });
  it('mêle un bureau hebdomadaire et un cycle de nuit, avec leur propre ancre', () => {
    const config = { ...settings(), namedCycles: [{ code: 'office', label: 'Bureau', anchorDate: date, days: ['DAY', 'DAY', 'DAY', 'DAY', 'DAY', null, null] },
      { code: 'night', label: 'Nuit', anchorDate: addDays(date, 1), days: ['NIGHT', null] }] };
    const rows = generateTeamPlanning({ teamId: 'team', start: date, end: addDays(date, 6), settings: parseTeamPlanningSettings(config), members: [person('office'), person('night'), person('legacy')],
      assignments: [{ ...assignment('office'), cycleCode: 'office' }, { ...assignment('night'), cycleCode: 'night' }, assignment('legacy')] });
    expect(rows.filter((row) => row.userId === 'office').map((row) => row.date)).toEqual([0, 1, 2, 3, 4].map((offset) => addDays(date, offset)));
    expect(rows.filter((row) => row.userId === 'night').map((row) => [row.date, row.slotCode])).toEqual([1, 3, 5].map((offset) => [addDays(date, offset), 'NIGHT']));
    expect(rows.filter((row) => row.userId === 'legacy').map((row) => row.date)).toEqual([0, 2, 4, 6].map((offset) => addDays(date, offset)));
  });
  it('préserve le modulo d’une ancienne affectation lorsque le cycle raccourcit', () => {
    const rows = generateTeamPlanning({ teamId: 'team', start: date, end: date, settings: settings(), members: [person()], assignments: [{ ...assignment(), offset: 4 }] });
    expect(rows.map((row) => row.slotCode)).toEqual(['DAY']);
  });
  it('refuse les codes de cycle dupliqués, créneaux absents et références disparues', () => {
    const named = { code: 'named', label: 'Nommé', anchorDate: date, days: ['DAY'] };
    expect(() => parseTeamPlanningSettings({ ...settings(), namedCycles: [named, named] })).toThrow(expect.objectContaining({ code: 'duplicate_cycle' }));
    expect(() => parseTeamPlanningSettings({ ...settings(), namedCycles: [{ ...named, days: ['MISSING'] }] })).toThrow(expect.objectContaining({ code: 'unknown_slot' }));
    expect(() => generateTeamPlanning({ teamId: 'team', start: date, end: date, settings: settings(), members: [person()], assignments: [{ ...assignment(), cycleCode: 'removed' }] })).toThrow(expect.objectContaining({ code: 'unknown_cycle' }));
  });
  it('calcule le premier jour sur le cycle choisi et valide les révisions futures', () => {
    const config = { ...settings(), namedCycles: [{ code: 'named', label: 'Nommé', anchorDate: date, days: ['DAY', 'NIGHT', null] }] };
    const application = { groupId: 'g', expectedVersion: 1, configVersion: 1, startDate: addDays(date, 1), endDate: null, firstCycleDay: 1, positionCode: 'P', cycleCode: 'named' };
    const revisions = [{ version: 1, effectiveFrom: date, settings: config }];
    expect(normalizeRotationApplication(application).cycleCode).toBe('named');
    expect(rotationApplicationOffset(application, revisions, date)).toBe(2);
    expect(() => rotationApplicationOffset(application, [...revisions, { version: 2, effectiveFrom: addDays(date, 2), settings: settings() }], date)).toThrow(expect.objectContaining({ code: 'unknown_cycle' }));
    const shorter = { ...config, namedCycles: [{ ...config.namedCycles[0], days: ['DAY'] }] };
    expect(() => rotationApplicationOffset(application, [...revisions, { version: 2, effectiveFrom: addDays(date, 2), settings: shorter }], date)).toThrow(expect.objectContaining({ code: 'invalid_cycle_offset' }));
  });
});

describe('besoins datés et plages de pointe', () => {
  it('remplace un besoin par deux plages distinctes et identifiables sans besoin implicite hors plage', () => {
    const config = parseTeamPlanningSettings({ ...settings(), coverageOverrides: [override({ id: 'morning', startMinute: 600, endMinute: 660, endDayOffset: 0 }), override({ id: 'peak', startMinute: 840, endMinute: 900, endDayOffset: 0, required: 2 })] });
    const result = simulate([service({ startMinute: 600, endMinute: 660 }), service({ id: 'late', userId: 'other', startMinute: 840, endMinute: 900 })], config, [person(), person('other')]);
    expect(result.coverage).toEqual([expect.objectContaining({ coverageId: 'morning', available: 1, below: false }), expect.objectContaining({ coverageId: 'peak', available: 1, required: 2, below: true })]);
    expect(result.issues.filter((issue) => issue.code.startsWith('coverage'))).toEqual([expect.objectContaining({ coverageId: 'peak', level: 'block' })]);
  });
  it('permet une fermeture datée puis retrouve le besoin habituel le lendemain', () => {
    const config = parseTeamPlanningSettings({ ...settings(), coverageOverrides: [override({ required: 0 })] });
    const result = simulateTeamPlanning({ teamId: 'team', start: date, end: addDays(date, 1), settings: config, shifts: [], members: [person()] });
    expect(result.coverage).toEqual([expect.objectContaining({ date: addDays(date, 1), required: 1 })]);
  });
  it('respecte les jours du besoin, y compris une ouverture exceptionnelle un jour habituellement fermé', () => {
    const config = parseTeamPlanningSettings({ ...settings(), coverageWeekdays: [2], coverageOverrides: [override({ weekdays: [1] })] });
    expect(simulate([], config).coverage).toHaveLength(1);
    const nextWeekOnly = parseTeamPlanningSettings({ ...config, coverageOverrides: [override({ endDate: addDays(date, 7), weekdays: [2] })] });
    expect(simulate([], nextWeekOnly).coverage).toEqual([]);
  });
  it('interprète correctement une plage après minuit dans un créneau de nuit', () => {
    const config = parseTeamPlanningSettings({ ...settings(), positions: [{ ...settings().positions[0], minimumBySlot: {} }], coverageOverrides: [override({ slotCode: 'NIGHT', startMinute: 60, endMinute: 120, endDayOffset: 1 })] });
    const result = simulate([service({ slotCode: 'NIGHT', startMinute: 1320, endMinute: 360, endDayOffset: 1 })], config);
    expect(result.coverage).toEqual([expect.objectContaining({ coverageId: 'need', available: 1, below: false })]);
  });
  it.each([
    { endDate: addDays(date, -1) }, { slotCode: 'absent' }, { positionCode: 'absent' }, { startMinute: 600 },
    { startMinute: 500, endMinute: 660, endDayOffset: 0 as const }, { weekdays: [2] }, { weekdays: [1, 1] },
  ])('refuse un besoin contradictoire ou inapplicable %j', (patch) => {
    expect(() => parseTeamPlanningSettings({ ...settings(), coverageOverrides: [override(patch)] })).toThrow();
  });
  it('refuse les plages qui se chevauchent, mais accepte une relève exacte et des jours distincts', () => {
    const first = override({ id: 'first', endDate: addDays(date, 10), startMinute: 600, endMinute: 660, endDayOffset: 0 });
    const second = override({ id: 'second', endDate: addDays(date, 10), startMinute: 659, endMinute: 720, endDayOffset: 0 });
    expect(() => parseTeamPlanningSettings({ ...settings(), coverageOverrides: [first, second] })).toThrow(expect.objectContaining({ code: 'overlapping_coverage_overrides' }));
    expect(() => parseTeamPlanningSettings({ ...settings(), coverageOverrides: [first, { ...second, startMinute: 660 }] })).not.toThrow();
    expect(() => parseTeamPlanningSettings({ ...settings(), coverageOverrides: [{ ...first, weekdays: [1] }, { ...second, weekdays: [2] }] })).not.toThrow();
    expect(() => parseTeamPlanningSettings({ ...settings(), coverageOverrides: [first, { ...second, id: 'first', startMinute: 660 }] })).toThrow(expect.objectContaining({ code: 'duplicate_coverage_override' }));
  });
  it('ne contrôle que la partie encore à venir lorsque l’ajustement fournit une heure de référence', () => {
    const config = parseTeamPlanningSettings({ ...settings(), coverageOverrides: [override({ id: 'past', startMinute: 540, endMinute: 600, endDayOffset: 0 }), override({ id: 'future', startMinute: 600, endMinute: 900, endDayOffset: 0 })] });
    const late = service({ startMinute: 720, endMinute: 900 });
    expect(simulate([late], config).canPublish).toBe(false);
    const result = simulate([late], config, [person()], civilTimeToInstant(date, 720, config.timezone));
    expect(result.coverage).toEqual([expect.objectContaining({ coverageId: 'future', available: 1, below: false })]);
    expect(result.canPublish).toBe(true);
  });
});

describe('pauses positionnées et couverture réelle', () => {
  it('préserve les pauses historiques sans inventer une absence horaire', () => {
    const historical = service({ breakMinutes: 30, plannedBreaks: [] });
    expect(teamShiftMinutes(historical)).toBe(450);
    expect(simulate([historical]).coverage[0].available).toBe(1);
    expect(parsePlannedBreaks([])).toEqual([]);
    expect(parsePlannedBreaks(undefined)).toEqual([]);
    expect(parsePlannedBreaks(null)).toEqual([]);
  });
  it('retire la pause de la couverture et permet des pauses décalées assurant une présence continue', () => {
    const first = service({ breakMinutes: 30, plannedBreaks: [{ startMinute: 720, dayOffset: 0, durationMinutes: 30 }] });
    const second = service({ id: 'second', userId: 'other', breakMinutes: 30, plannedBreaks: [{ startMinute: 750, dayOffset: 0, durationMinutes: 30 }] });
    expect(simulate([first]).coverage[0].available).toBe(0);
    const result = simulate([first, second], settings(), [person(), person('other')]);
    expect(result.coverage[0]).toMatchObject({ available: 1, below: false });
    expect(result.totalMinutes).toBe(900);
    expect(result.canPublish).toBe(true);
  });
  it('copie les pauses du modèle et accepte une exception explicitement déplacée', () => {
    const config = settings(); config.slots[0] = { ...config.slots[0], breakMinutes: 30, plannedBreaks: [{ startMinute: 720, dayOffset: 0, durationMinutes: 30 }] };
    const [row] = generateTeamPlanning({ teamId: 'team', start: date, end: date, settings: parseTeamPlanningSettings(config), members: [person()], assignments: [assignment()] });
    expect(row.plannedBreaks).toEqual(config.slots[0].plannedBreaks);
    const timing = resolveDraftShiftTiming(config, config.slots[0], date, { startMinute: 540, endMinute: 1020, endDayOffset: 0, breakMinutes: 30, plannedBreaks: [{ startMinute: 780, dayOffset: 0, durationMinutes: 30 }] });
    expect(timing.plannedBreaks).toEqual([{ startMinute: 780, dayOffset: 0, durationMinutes: 30 }]);
  });
  it.each([
    [{ startMinute: 720, dayOffset: 0, durationMinutes: 20 }],
    [{ startMinute: 530, dayOffset: 0, durationMinutes: 30 }],
    [{ startMinute: 1010, dayOffset: 0, durationMinutes: 30 }],
    [{ startMinute: 720, dayOffset: 1, durationMinutes: 30 }],
    [{ startMinute: 720, dayOffset: 0, durationMinutes: 15 }, { startMinute: 730, dayOffset: 0, durationMinutes: 15 }],
  ])('bloque les pauses invalides sans casser la lecture des anciens brouillons %j', (...plannedBreaks) => {
    const row = service({ breakMinutes: 30, plannedBreaks: plannedBreaks as PlanningShift['plannedBreaks'] });
    expect(() => teamShiftMinutes(row)).toThrow(expect.objectContaining({ code: 'invalid_planned_break' }));
    const result = simulate([row]);
    expect(result).toMatchObject({ canPublish: false, totalMinutes: 0 });
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'invalid_planned_break', level: 'block' }));
    expect(result.coverage[0].available).toBe(0);
  });
  it('mesure une pause en durée écoulée pendant le passage à l’heure d’été', () => {
    const row = service({ date: '2030-03-30', slotCode: 'NIGHT', startMinute: 1320, endMinute: 360, endDayOffset: 1, breakMinutes: 90,
      plannedBreaks: [{ startMinute: 90, dayOffset: 1, durationMinutes: 90 }] });
    expect(teamShiftMinutes(row)).toBe(330);
    const intervals = teamShiftWorkingIntervals(row);
    expect(intervals[1].start - intervals[0].end).toBe(90);
    expect(intervals.reduce((sum, interval) => sum + interval.end - interval.start, 0)).toBe(330);
  });
  it.each([['2030-03-30', 390], ['2030-10-26', 510]] as const)('place une pause inexistante ou ambiguë du lendemain de %s et compte la durée réelle', (nightDate, minutes) => {
    const row = service({ date: nightDate, slotCode: 'NIGHT', startMinute: 1320, endMinute: 360, endDayOffset: 1, breakMinutes: 30,
      plannedBreaks: [{ startMinute: 150, dayOffset: 1, durationMinutes: 30 }] });
    expect(teamShiftMinutes(row)).toBe(minutes);
    expect(planningShiftDstAdjustments(row)).toEqual([expect.objectContaining({ kind: 'break', civilMinute: 150 })]);
  });
});

describe('sévérité configurée et validité datée des qualifications', () => {
  it('conserve les avertissements historiques mais bloque selon chaque réglage explicite', () => {
    const config = { ...settings(), minRestMinutes: 660, maxWeekMinutes: 600 };
    const shifts = [service(), service({ id: 'night', slotCode: 'NIGHT', startMinute: 1320, endMinute: 360, endDayOffset: 1 })];
    const historical = simulate(shifts, config);
    expect(historical.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'rest', level: 'warn' }), expect.objectContaining({ code: 'weekly_hours', level: 'warn' })]));
    expect(historical.canPublish).toBe(true);
    const strict = simulate(shifts, { ...config, restSeverity: 'BLOCK', weeklyHoursSeverity: 'BLOCK' });
    expect(strict.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'rest', level: 'block' }), expect.objectContaining({ code: 'weekly_hours', level: 'block' })]));
    expect(strict.canPublish).toBe(false);
  });
  it('contrôle la validité durant toute une nuit et considère minuit comme une borne exclusive', () => {
    const member = { ...person(), skillIds: ['skill'], skillValidity: { skill: [{ startsOn: null, endsOn: date }] } };
    const night = service({ slotCode: 'NIGHT', startMinute: 1320, endMinute: 360, endDayOffset: 1, requiredSkillIds: ['skill'] });
    expect(simulate([night], settings(), [member]).issues).toContainEqual(expect.objectContaining({ code: 'missing_skill', level: 'block' }));
    const midnight = service({ ...night, endMinute: 0, endsAt: civilTimeToInstant(addDays(date, 1), 0, 'Europe/Paris') });
    expect(simulate([midnight], settings(), [member]).issues.some((issue) => issue.code === 'missing_skill')).toBe(false);
    const renewed = { ...member, skillValidity: { skill: [{ startsOn: null, endsOn: date }, { startsOn: addDays(date, 1), endsOn: null }] } };
    expect(simulate([night], settings(), [renewed]).issues.some((issue) => issue.code === 'missing_skill')).toBe(false);
  });
});
