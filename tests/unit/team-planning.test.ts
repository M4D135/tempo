import { describe, expect, it } from 'vitest';
import { addDays } from '@/lib/dates';
import { civilTimeToInstant } from '@/lib/shift-time';
import { defaultSchedule } from '@/server/domain/duration';
import { defaultTeamPlanningSettings, generateTeamPlanning, parseTeamPlanningSettings, planningSettingsAt, planningShiftAbsence, simulateTeamPlanning, teamShiftMinutes, validatePlanningRange,
  teamShiftWorkingIntervals, type PlanningMember, type PlanningShift, type TeamPlanningSettings } from '@/server/domain/team-planning';

const date = '2030-01-07';
function member(id = 'person'): PlanningMember { return { id, primaryTeamId: 'team', memberships: [], schedule: defaultSchedule(), requests: [], holidays: new Set(), skillIds: ['skill'] }; }
function settings() { return defaultTeamPlanningSettings(date); }
function nightSettings(): TeamPlanningSettings { return { ...settings(), mode: 'CYCLE', respectHolidays: false, coverageWeekdays: [1, 2, 3, 4, 5, 6, 7],
  slots: [{ code: 'N', label: 'Nuit', startMinute: 1320, endMinute: 360, endDayOffset: 1, breakMinutes: 0 }],
  cycle: { anchorDate: date, days: ['N', null] }, positions: [{ code: 'P', label: 'Poste', skillIds: ['skill'], minimumBySlot: { N: 1 } }] }; }
function shift(input: Partial<PlanningShift> = {}): PlanningShift {
  const civil = { date, startMinute: 540, endMinute: 720, endDayOffset: 0, ...input };
  return { id: 'shift', teamId: 'team', userId: 'person', slotCode: 'AM', positionCode: 'GENERAL', breakMinutes: 0, requiredSkillIds: [], timeZone: 'Europe/Paris',
    startsAt: civilTimeToInstant(civil.date, civil.startMinute, 'Europe/Paris'), endsAt: civilTimeToInstant(addDays(civil.date, civil.endDayOffset), civil.endMinute, 'Europe/Paris'), ...civil };
}
const simulate = (shifts: PlanningShift[], members = [member()], config = settings(), neighbouringShifts: PlanningShift[] = []) => simulateTeamPlanning({ teamId: 'team', start: date, end: date, shifts, members, settings: config, neighbouringShifts });

describe('planning bureau et cycles datés', () => {
  it('génère le bureau selon les demi-journées individuelles et les jours fériés', () => {
    const person = member();
    person.schedule = defaultSchedule().map((day) => ({ ...day, afternoonWorking: false }));
    person.holidays = new Set([addDays(date, 1)]);
    const rows = generateTeamPlanning({ teamId: 'team', start: date, end: addDays(date, 2), settings: settings(), members: [person], assignments: [] });
    expect(rows.map((row) => [row.date, row.slotCode])).toEqual([[date, 'AM'], [addDays(date, 2), 'AM']]);
  });
  it('ne compte un rattachement secondaire qu’aux dates où il s’applique', () => {
    const person = member(); person.primaryTeamId = 'other'; person.memberships = [{ teamId: 'team', startDate: addDays(date, 1), endDate: addDays(date, 1) }];
    const rows = generateTeamPlanning({ teamId: 'team', start: date, end: addDays(date, 2), settings: settings(), members: [person], assignments: [] });
    expect(rows).toHaveLength(2); expect(rows.every((row) => row.date === addDays(date, 1))).toBe(true);
  });
  it('décale le cycle et garde les jours de repos explicitement prévus', () => {
    const config = nightSettings();
    const rows = generateTeamPlanning({ teamId: 'team', start: date, end: addDays(date, 3), settings: config, members: [member()], assignments: [{ userId: 'person', startDate: date, endDate: null, offset: 1, positionCode: 'P' }] });
    expect(rows.map((row) => row.date)).toEqual([addDays(date, 1), addDays(date, 3)]);
    expect(rows[0].requiredSkillIds).toEqual(['skill']);
  });
  it('refuse les cycles non affectés et les périodes d’affectation concurrentes', () => {
    const input = { teamId: 'team', start: date, end: date, settings: nightSettings(), members: [member()] };
    expect(() => generateTeamPlanning({ ...input, assignments: [] })).toThrow('Affectez chaque membre');
    const assignment = { userId: 'person', startDate: date, endDate: null, offset: 0, positionCode: 'P' };
    expect(() => generateTeamPlanning({ ...input, assignments: [assignment, assignment] })).toThrow('se chevauchent');
  });
  it('applique les révisions à leur date et départage par version à date identique', () => {
    const later = settings(); later.slots[0].startMinute = 600;
    const revisions = [{ version: 1, effectiveFrom: date, settings: settings() }, { version: 2, effectiveFrom: addDays(date, 1), settings: later }, { version: 3, effectiveFrom: addDays(date, 1), settings: { ...later, minRestMinutes: 720 } }];
    const rows = generateTeamPlanning({ teamId: 'team', start: date, end: addDays(date, 1), settings: settings(), revisions, members: [member()], assignments: [] });
    expect(rows.filter((row) => row.slotCode === 'AM').map((row) => row.startMinute)).toEqual([540, 600]);
    expect(planningSettingsAt(revisions, addDays(date, 1)).minRestMinutes).toBe(720);
    expect(() => planningSettingsAt(revisions, addDays(date, -1))).toThrow('Aucun paramétrage');
  });
  it('préserve le passé et borne les fenêtres générées', () => {
    expect(() => validatePlanningRange(date, date, date)).toThrow('au plus tôt demain');
    expect(() => validatePlanningRange(date, addDays(date, 62))).toThrow('1 à 62 jours');
  });
  it.each([
    ['durée nulle', (config: TeamPlanningSettings) => { config.slots[0].endMinute = config.slots[0].startMinute; }],
    ['codes dupliqués', (config: TeamPlanningSettings) => { config.slots.push(config.slots[0]); }],
    ['code inconnu', (config: TeamPlanningSettings) => { config.cycle.days[0] = 'UNKNOWN'; }],
    ['bureau traverse midi', (config: TeamPlanningSettings) => { config.slots[0].endMinute = 780; }],
    ['fuseau invalide', (config: TeamPlanningSettings) => { config.timezone = 'Ailleurs'; }],
  ] as const)('refuse un paramétrage invalide : %s', (_label, mutate) => { const config = settings(); mutate(config); expect(() => parseTeamPlanningSettings(config)).toThrow(); });
});

describe('simulation fraîche par poste et créneau', () => {
  it('ne déclenche pas 11 h de repos entre matin et après-midi du bureau', () => {
    const rows = generateTeamPlanning({ teamId: 'team', start: date, end: date, settings: settings(), members: [member()], assignments: [] });
    expect(simulate(rows).issues).toEqual([]);
    expect(simulate(rows).totalMinutes).toBe(420);
    expect(simulate(rows, [member()], { ...settings(), mode: 'CYCLE' }).issues.some((issue) => issue.code === 'rest')).toBe(true);
  });
  it('trouve une couverture absente même s’il n’existe aucune ligne affectée', () => {
    const result = simulate([], [member()], { ...settings(), coverageMode: 'BLOCK' });
    expect(result.canPublish).toBe(false); expect(result.coverage).toHaveLength(2);
    expect(result.issues.every((issue) => issue.code === 'coverage_confirmed')).toBe(true);
  });
  it('retire une personne non qualifiée de la couverture du poste', () => {
    const result = simulate([shift({ requiredSkillIds: ['missing'] })]);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'missing_skill', level: 'block' })]));
    expect(result.coverage[0].available).toBe(0);
  });
  it('sépare les absences acceptées, provisoires et annulations en attente', () => {
    const person = member(); person.requests = [{ startDate: date, endDate: date, startPart: 'FULL', endPart: 'FULL', status: 'PENDING' }];
    expect(simulate([shift()], [person]).coverage[0]).toMatchObject({ available: 0, tentative: 1, confirmedBelow: false });
    person.requests = [{ ...person.requests[0], status: 'CANCELLATION_PENDING' }];
    expect(simulate([shift()], [person]).issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'confirmed_absence', level: 'block' })]));
  });
  it('détecte un conflit interéquipe et le repos avec la nuit précédente', () => {
    const otherTeam = shift({ id: 'elsewhere', teamId: 'other', startMinute: 660, endMinute: 840 });
    expect(simulate([shift()], [member()], settings(), [otherTeam]).issues.some((issue) => issue.code === 'overlap')).toBe(true);
    const previous = shift({ id: 'night', date: addDays(date, -1), startMinute: 1320, endMinute: 360, endDayOffset: 1 });
    expect(simulate([shift()], [member()], settings(), [previous]).issues.some((issue) => issue.code === 'rest')).toBe(true);
  });
  it('consulte le matin du lendemain pour un service de nuit', () => {
    const night = shift({ startMinute: 1320, endMinute: 360, endDayOffset: 1 });
    expect(planningShiftAbsence(night, [{ startDate: addDays(date, 1), endDate: addDays(date, 1), startPart: 'MORNING', endPart: 'MORNING', status: 'APPROVED' }])).toBe('confirmed');
    expect(planningShiftAbsence(night, [{ startDate: date, endDate: date, startPart: 'MORNING', endPart: 'MORNING', status: 'APPROVED' }])).toBeNull();
  });
  it('refuse le lendemain d’une nuit hors période de rattachement', () => {
    const person = member(); person.primaryTeamId = null; person.memberships = [{ teamId: 'team', startDate: date, endDate: date }];
    const result = simulate([shift({ slotCode: 'N', positionCode: 'P', startMinute: 1320, endMinute: 360, endDayOffset: 1 })], [person], nightSettings());
    expect(result.issues.some((issue) => issue.code === 'outside_membership')).toBe(true);
  });
  it('calcule 7 h ou 9 h réelles lors des changements d’heure', () => {
    expect(teamShiftMinutes(shift({ date: '2026-03-28', startMinute: 1320, endMinute: 360, endDayOffset: 1 }))).toBe(420);
    expect(teamShiftMinutes(shift({ date: '2026-10-24', startMinute: 1320, endMinute: 360, endDayOffset: 1 }))).toBe(540);
  });
  it.each([60, 90])('refuse une pause de %i min lorsque le passage à l’heure d’été réduit le service à 60 min', (breakMinutes) => {
    const serviceDate = '2030-03-31';
    const config = nightSettings();
    config.slots[0] = { ...config.slots[0], startMinute: 90, endMinute: 210, endDayOffset: 0, breakMinutes };
    config.cycle = { anchorDate: serviceDate, days: ['N'] };
    // La définition civile est valide : seule sa réalisation datée perd une heure.
    expect(parseTeamPlanningSettings(config)).toEqual(config);
    expect(() => generateTeamPlanning({ teamId: 'team', start: serviceDate, end: serviceDate, settings: config, members: [member()],
      assignments: [{ userId: 'person', startDate: serviceDate, endDate: null, offset: 0, positionCode: 'P' }] })).toThrow(expect.objectContaining({ code: 'invalid_shift_duration', message: expect.stringContaining(serviceDate) }));
  });
  it('accepte les mêmes horaires et pause hors changement d’heure et compte le retour à l’heure d’hiver', () => {
    expect(teamShiftMinutes(shift({ date: '2030-03-30', startMinute: 90, endMinute: 210, breakMinutes: 90 }))).toBe(30);
    expect(teamShiftMinutes(shift({ date: '2030-10-27', startMinute: 90, endMinute: 210, breakMinutes: 90 }))).toBe(90);
    expect(teamShiftMinutes(shift({ date: '2030-10-27', startMinute: 0, endMinute: 0, endDayOffset: 1 }))).toBe(1500);
  });
  it.each([-1, NaN, Infinity, 0.5, 180])('refuse une pause stockée invalide : %s', (breakMinutes) => {
    expect(() => teamShiftMinutes(shift({ breakMinutes }))).toThrow(expect.objectContaining({ code: 'invalid_shift_duration' }));
  });
  it('bloque un ancien créneau de durée négative sans diminuer le volume ni gonfler la couverture', () => {
    const invalid = shift({ id: 'old', date: '2030-03-31', startMinute: 90, endMinute: 210, breakMinutes: 90, slotCode: 'N', positionCode: 'P' });
    const valid = shift({ id: 'valid', date: invalid.date, startMinute: 600, endMinute: 720 });
    const result = simulateTeamPlanning({ teamId: 'team', start: invalid.date, end: invalid.date, settings: nightSettings(), members: [member()], shifts: [invalid, valid] });
    expect(result).toMatchObject({ canPublish: false, totalMinutes: 120, shiftCount: 2 });
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'invalid_shift_duration', shiftId: 'old', level: 'block', message: expect.stringContaining('exclu du volume') }));
    expect(result.coverage[0]).toMatchObject({ available: 0, assigned: 1 });
  });
  it('bloque aussi un voisin invalide de la même personne, sans impliquer les autres personnes', () => {
    const invalid = shift({ id: 'old', teamId: 'other', breakMinutes: 180 });
    const result = simulate([shift()], [member()], settings(), [invalid]);
    expect(result.canPublish).toBe(false);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'invalid_shift_duration', shiftId: invalid.id }));
    expect(result.totalMinutes).toBe(180);
    expect(simulate([shift()], [member()], settings(), [{ ...invalid, userId: 'other-person' }]).canPublish).toBe(true);
  });
  it.each([new Date(NaN), civilTimeToInstant(date, 540, 'Europe/Paris')])('bloque un ancien créneau aux instants invalides sans casser la simulation', (endsAt) => {
    const result = simulate([shift({ endsAt })]);
    expect(result).toMatchObject({ canPublish: false, totalMinutes: 0 });
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'invalid_instant', level: 'block' }));
  });
  it('génère un service ambigu sur la première occurrence et avertit', () => {
    const config = nightSettings(); config.slots[0] = { ...config.slots[0], startMinute: 150, endMinute: 360, endDayOffset: 0 };
    config.cycle = { anchorDate: '2026-10-25', days: ['N'] };
    const rows = generateTeamPlanning({ teamId: 'team', start: '2026-10-25', end: '2026-10-25', settings: config, members: [member()], assignments: [{ userId: 'person', startDate: '2026-10-25', endDate: null, offset: 0, positionCode: 'P' }] });
    expect(rows).toHaveLength(1);
    expect(new Date(rows[0].startsAt).toISOString()).toBe('2026-10-25T00:30:00.000Z');
    const result = simulateTeamPlanning({ teamId: 'team', start: '2026-10-25', end: '2026-10-25', settings: config, members: [member()], shifts: rows });
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'dst_adjustment', level: 'warn', shiftId: rows[0].id, message: 'Changement d’heure : le début de 02:30 est placé sur la première occurrence de cette heure.' }));
  });
  it('n’invente aucun déficit sur les jours qui ne sont pas encore publiés', () => {
    const result = simulateTeamPlanning({ teamId: 'team', start: date, end: addDays(date, 1), settings: settings(), members: [member()], shifts: [], coverageDates: new Set([date]) });
    expect(new Set(result.coverage.map((row) => row.date))).toEqual(new Set([date]));
  });
  it('génère une nuit de changement d’heure avec pause positionnée et avertit', () => {
    const config = nightSettings();
    config.slots[0] = { ...config.slots[0], startMinute: 1260, endMinute: 300, endDayOffset: 1, breakMinutes: 30, plannedBreaks: [{ startMinute: 120, dayOffset: 1, durationMinutes: 30 }] };
    config.cycle = { anchorDate: '2026-10-19', days: ['N'] };
    const rows = generateTeamPlanning({ teamId: 'team', start: '2026-10-19', end: '2026-11-01', settings: config, members: [member()], assignments: [{ userId: 'person', startDate: '2026-10-19', endDate: null, offset: 0, positionCode: 'P' }] });
    expect(rows).toHaveLength(14);
    const result = simulateTeamPlanning({ teamId: 'team', start: '2026-10-19', end: '2026-11-01', settings: config, members: [member()], shifts: rows });
    expect(result.canPublish).toBe(true);
    const dst = result.issues.filter((issue) => issue.code === 'dst_adjustment');
    expect(dst).toHaveLength(1);
    expect(dst[0]).toMatchObject({ level: 'warn', date: '2026-10-24', message: 'Changement d’heure : la pause de 02:00 est placée sur la première occurrence de cette heure.' });
  });
  it('place une pause sautée à l’heure suivante et la retire du temps travaillé', () => {
    const config = nightSettings();
    config.slots[0] = { ...config.slots[0], startMinute: 1260, endMinute: 300, endDayOffset: 1, breakMinutes: 30, plannedBreaks: [{ startMinute: 150, dayOffset: 1, durationMinutes: 30 }] };
    config.cycle = { anchorDate: '2027-03-22', days: ['N'] };
    const rows = generateTeamPlanning({ teamId: 'team', start: '2027-03-22', end: '2027-04-04', settings: config, members: [member()], assignments: [{ userId: 'person', startDate: '2027-03-22', endDate: null, offset: 0, positionCode: 'P' }] });
    const result = simulateTeamPlanning({ teamId: 'team', start: '2027-03-22', end: '2027-04-04', settings: config, members: [member()], shifts: rows });
    const dst = result.issues.filter((issue) => issue.code === 'dst_adjustment');
    expect(dst).toHaveLength(1);
    expect(dst[0]).toMatchObject({ level: 'warn', date: '2027-03-27', message: 'Changement d’heure : la pause de 02:30 est placée à 03:00.' });
    const night = rows.find((row) => row.date === '2027-03-27')!;
    const intervals = teamShiftWorkingIntervals(night);
    const pauseStart = civilTimeToInstant('2027-03-28', 180, 'Europe/Paris').getTime() / 60_000;
    expect(intervals.some((interval, index) => interval.end === pauseStart && intervals[index + 1]?.start === pauseStart + 30)).toBe(true);
  });
  it('avertit sur une borne de couverture ambiguë sans casser la simulation', () => {
    const config = nightSettings();
    config.slots[0] = { ...config.slots[0], startMinute: 1080, endMinute: 120, endDayOffset: 1, breakMinutes: 0 };
    config.cycle = { anchorDate: '2026-10-24', days: ['N'] };
    const result = simulateTeamPlanning({ teamId: 'team', start: '2026-10-24', end: '2026-10-24', settings: config, members: [member()], shifts: [] });
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'dst_adjustment', level: 'warn', date: '2026-10-24', slotCode: 'N', positionCode: 'P', message: 'Changement d’heure : la plage requise de Poste · Nuit finit à 02:00, placée sur la première occurrence.' }));
  });
});
