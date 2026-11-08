import { describe, expect, it } from 'vitest';
import { addDays, eachDay } from '@/lib/dates';
import { defaultSchedule } from '@/server/domain/duration';
import { civilTimeToInstant } from '@/lib/shift-time';
import {
  defaultTeamPlanningSettings, generateTeamPlanning, parseTeamPlanningSettings, simulateTeamPlanning,
  type PlanningMember, type PlanningShift, type TeamPlanningSettings,
} from '@/server/domain/team-planning';
import { explainShiftReplacement, type ExchangeMember, type ExchangeShift } from '@/server/domain/shift-exchanges';

// Constat R2 (rapport H §B.2-2, rapport D §8) : preuves de l'audit rejouées
// sur le moteur pur, avec les seuils par défaut du produit (repos 660 min,
// plafond 2 880 min, aucune clé R2 enregistrée : ancien paramétrage).
const TEAM = 'team-1';
const member = (id: string): PlanningMember => ({ id, primaryTeamId: TEAM, memberships: [], schedule: null, holidays: new Set(), requests: [], skillIds: [] });
function settings(over: Partial<TeamPlanningSettings> = {}): TeamPlanningSettings {
  return parseTeamPlanningSettings({ ...defaultTeamPlanningSettings('2026-11-02'), mode: 'CYCLE', coverageWeekdays: [1, 2, 3, 4, 5, 6, 7],
    positions: [{ code: 'GENERAL', label: 'Équipe', skillIds: [], minimumBySlot: {} }], ...over });
}
function run(s: TeamPlanningSettings, start: string, end: string) {
  const members = [member('u1')];
  const shifts = generateTeamPlanning({ teamId: TEAM, start, end, settings: s, members,
    assignments: [{ userId: 'u1', startDate: '2026-01-01', endDate: null, offset: 0, positionCode: 'GENERAL' }] });
  return simulateTeamPlanning({ teamId: TEAM, start, end, settings: s, shifts, members });
}
const summary = (issues: readonly { code: string; level: string; date: string }[], codes: string[]) =>
  issues.filter((issue) => codes.includes(issue.code)).map((issue) => `${issue.level}:${issue.code}@${issue.date}`);
const R2_CODES = ['day_hours', 'consecutive_days', 'weekly_rest', 'break'];

describe('constat R2 : repères de durée du travail du planning (Code du travail, en avertissement)', () => {
  it('cas A : 12 h par jour sans pause, quatre jours par semaine, alerte durée et pause sans bloquer', () => {
    const sim = run(settings({ slots: [{ code: 'J', label: 'Jour 12 h', startMinute: 420, endMinute: 1140, endDayOffset: 0, breakMinutes: 0 }],
      cycle: { anchorDate: '2026-11-02', days: ['J', 'J', 'J', 'J', null, null, null] } }), '2026-11-02', '2026-11-29');
    expect(sim.canPublish).toBe(true);
    const days = sim.issues.filter((issue) => issue.code === 'day_hours');
    expect(days).toHaveLength(16);
    expect(days.every((issue) => issue.level === 'warn' && issue.userId === 'u1')).toBe(true);
    expect(days[0].message).toContain('12 h planifiées sur la journée, au-delà du repère de 10 h');
    expect(sim.issues.filter((issue) => issue.code === 'break')).toHaveLength(16);
    // 48 h pile, quatre jours d'affilée, trois jours de repos : rien d'autre.
    expect(summary(sim.issues, ['weekly_hours', 'consecutive_days', 'weekly_rest'])).toEqual([]);
  });

  it('cas B : 28 jours d’affilée sans repos hebdomadaire, alerte jours consécutifs et repos hebdomadaire', () => {
    const sim = run(settings({ slots: [{ code: 'M', label: 'Matin', startMinute: 360, endMinute: 780, endDayOffset: 0, breakMinutes: 20 }],
      cycle: { anchorDate: '2026-11-02', days: ['M'] } }), '2026-11-02', '2026-11-29');
    expect(sim.canPublish).toBe(true);
    expect(summary(sim.issues, R2_CODES)).toEqual([
      'warn:consecutive_days@2026-11-08',
      // Décision R2 : un repos qui ne déborde que de quelques heures sur la
      // semaine ne suffit plus ; les deux semaines extrêmes sont signalées.
      'warn:weekly_rest@2026-11-02', 'warn:weekly_rest@2026-11-09', 'warn:weekly_rest@2026-11-16', 'warn:weekly_rest@2026-11-23',
    ]);
    expect(sim.issues.find((issue) => issue.code === 'consecutive_days')!.message).toBe('28 jours travaillés d’affilée, au-delà du repère de 6 jours.');
    expect(sim.issues.find((issue) => issue.code === 'weekly_rest')!.message).toContain('Aucun repos continu d’au moins 35 h');
  });

  it('cas C : un service de 24 h est signalé', () => {
    const sim = run(settings({ slots: [{ code: 'G', label: 'Garde 24 h', startMinute: 480, endMinute: 480, endDayOffset: 1, breakMinutes: 0 }],
      cycle: { anchorDate: '2026-11-02', days: ['G', null, null, null, null, null, null] } }), '2026-11-02', '2026-11-08');
    expect(summary(sim.issues, R2_CODES)).toEqual(['warn:break@2026-11-02', 'warn:day_hours@2026-11-02']);
  });

  it('un ancien paramétrage sans les nouvelles clés se lit tel quel et reçoit les valeurs par défaut en avertissement', () => {
    const legacy = JSON.parse(JSON.stringify({ ...defaultTeamPlanningSettings('2026-11-02'), mode: 'CYCLE', restSeverity: 'BLOCK',
      slots: [{ code: 'L', label: 'Long', startMinute: 360, endMinute: 1080, endDayOffset: 0, breakMinutes: 0 }],
      positions: [{ code: 'GENERAL', label: 'Équipe', skillIds: [], minimumBySlot: { L: 0 } }], cycle: { anchorDate: '2026-11-02', days: ['L', null] } }));
    const parsed = parseTeamPlanningSettings(legacy);
    expect(parsed).toEqual(legacy);
    const sim = run(parsed, '2026-11-02', '2026-11-02');
    expect(sim.canPublish).toBe(true);
    expect(summary(sim.issues, R2_CODES)).toEqual(['warn:break@2026-11-02', 'warn:day_hours@2026-11-02']);
  });

  it('respecte les seuils et sévérités enregistrés ; zéro désactive un repère', () => {
    const slots = [{ code: 'L', label: 'Long 12 h', startMinute: 360, endMinute: 1080, endDayOffset: 0 as const, breakMinutes: 0 }];
    const cycle = { anchorDate: '2026-11-02', days: ['L', null] };
    const strict = run(settings({ slots, cycle, dayHoursSeverity: 'BLOCK', breakSeverity: 'BLOCK' }), '2026-11-02', '2026-11-02');
    expect(strict.canPublish).toBe(false);
    expect(summary(strict.issues, R2_CODES)).toEqual(['block:break@2026-11-02', 'block:day_hours@2026-11-02']);
    const agreement = run(settings({ slots, cycle, maxDayMinutes: 720, minBreakMinutes: 0 }), '2026-11-02', '2026-11-02');
    expect(summary(agreement.issues, R2_CODES)).toEqual([]);
    expect(parseTeamPlanningSettings({ ...settings(), maxDayMinutes: 720 }).maxDayMinutes).toBe(720);
    expect(() => parseTeamPlanningSettings({ ...settings(), maxConsecutiveDays: -1 })).toThrow();
    expect(() => parseTeamPlanningSettings({ ...settings(), breakSeverity: 'IGNORE' })).toThrow();
  });

  it('une semaine de bureau classique ne déclenche aucun nouveau repère', () => {
    const sim = run(settings({ slots: [{ code: 'J', label: 'Journée', startMinute: 480, endMinute: 1020, endDayOffset: 0, breakMinutes: 60 }],
      cycle: { anchorDate: '2026-11-02', days: ['J', 'J', 'J', 'J', 'J', null, null] } }), '2026-11-02', '2026-11-29');
    expect(summary(sim.issues, R2_CODES)).toEqual([]);
  });
});

// Rapport D §8, cas 2c et 3 (script t03-rest) : brouillons saisis à la main.
describe('constat R2 : cas 2c et 3 du rapport D §8', () => {
  const s = settings({ timezone: 'Europe/Paris', respectHolidays: false,
    slots: [
      { code: 'M', label: 'Matin', startMinute: 300, endMinute: 780, endDayOffset: 0, breakMinutes: 0 },
      { code: 'L', label: 'Long 12 h', startMinute: 360, endMinute: 1080, endDayOffset: 0, breakMinutes: 0 },
    ],
    positions: [{ code: 'P', label: 'Poste', skillIds: [], minimumBySlot: { M: 0, L: 0 } }], cycle: { anchorDate: '2026-11-02', days: ['M'] } });
  const shift = (date: string, code: string): PlanningShift => {
    const slot = s.slots.find((item) => item.code === code)!;
    return { id: `${date}:${code}`, teamId: 'T', userId: 'u', date, slotCode: code, positionCode: 'P', startMinute: slot.startMinute, endMinute: slot.endMinute,
      endDayOffset: slot.endDayOffset, breakMinutes: 0, requiredSkillIds: [], timeZone: s.timezone,
      startsAt: civilTimeToInstant(date, slot.startMinute, s.timezone), endsAt: civilTimeToInstant(addDays(date, slot.endDayOffset), slot.endMinute, s.timezone) };
  };
  const simulate = (plan: PlanningShift[]) => simulateTeamPlanning({ teamId: 'T', start: '2026-11-02', end: '2026-11-29', settings: s, shifts: plan,
    members: [{ id: 'u', primaryTeamId: 'T', memberships: [], schedule: null, holidays: new Set(), requests: [], skillIds: [] }] });

  it('2c : dix jours consécutifs à 8 h sont signalés au septième jour', () => {
    const sim = simulate(eachDay('2026-11-04', '2026-11-13').map((date) => shift(date, 'M')));
    expect(sim.canPublish).toBe(true);
    expect(summary(sim.issues, ['consecutive_days'])).toEqual(['warn:consecutive_days@2026-11-10']);
  });

  it('3 : un service de 12 h est signalé', () => {
    const sim = simulate([shift('2026-11-02', 'L')]);
    expect(sim.canPublish).toBe(true);
    expect(summary(sim.issues, ['day_hours'])).toEqual(['warn:day_hours@2026-11-02']);
  });
});

// Relecture de la décision R2 (fin d'horizon) : publiée semaine après semaine,
// la semaine précédente ne garde pas un repos de 32 h présumé illimité.
describe('décision R2 (relecture) : semaine publiée raccourcie par la période suivante', () => {
  it('le brouillon de la semaine suivante signale la semaine publiée dont il raccourcit le repos', () => {
    const s = settings({ slots: [{ code: 'M', label: 'Matin', startMinute: 360, endMinute: 780, endDayOffset: 0, breakMinutes: 20 },
      { code: 'S', label: 'Soir', startMinute: 840, endMinute: 1320, endDayOffset: 0, breakMinutes: 20 }],
    cycle: { anchorDate: '2026-11-02', days: ['M', 'M', 'M', 'M', 'M', 'S', null] } });
    const generate = (start: string, end: string) => generateTeamPlanning({ teamId: TEAM, start, end, settings: s, members: [member('u1')],
      assignments: [{ userId: 'u1', startDate: '2026-01-01', endDate: null, offset: 0, positionCode: 'GENERAL' }] });
    const published = generate('2026-11-02', '2026-11-08');
    expect(summary(simulateTeamPlanning({ teamId: TEAM, start: '2026-11-02', end: '2026-11-08', settings: s, shifts: published, members: [member('u1')] }).issues, ['weekly_rest'])).toEqual([]);
    const sim = simulateTeamPlanning({ teamId: TEAM, start: '2026-11-09', end: '2026-11-15', settings: s, shifts: generate('2026-11-09', '2026-11-15'), members: [member('u1')], neighbouringShifts: published });
    // Samedi 22 h → lundi 6 h : 32 h, dont 26 h dans la semaine du 2 novembre.
    expect(summary(sim.issues, ['weekly_rest'])).toEqual(['warn:weekly_rest@2026-11-02']);
    expect(sim.issues.find((issue) => issue.code === 'weekly_rest')).toMatchObject({ userId: 'u1',
      message: 'Aucun repos continu d’au moins 35 h, dont 24 h dans la semaine (plus long repos dans la semaine : 26 h, au sein d’un repos continu de 32 h).' });
  });
});

describe('constat R2 : mêmes contrôles pour l’explication d’un remplacement (cas H)', () => {
  const mk = (id: string, userId: string, date: string): ExchangeShift => ({ id, teamId: TEAM, userId, date,
    startMinute: 360, endMinute: 780, endDayOffset: 0, breakMinutes: 20, startsAt: `${date}T05:00:00.000Z`, endsAt: `${date}T12:00:00.000Z`,
    timeZone: 'Europe/Paris', requiredSkillIds: [], active: true, published: true, version: 1 });
  const week = ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07'];
  const assignments = week.map((date, index) => mk(`s${index}`, 'cand', date));
  const sunday = mk('target', 'other', '2026-11-08');
  const candidate: ExchangeMember = { ...member('cand'), active: true };
  const explain = (rules: Parameters<typeof explainShiftReplacement>[0]['rules']) => explainShiftReplacement({ shift: sunday, candidate,
    assignments: [...assignments, sunday], rules, now: '2026-10-20T00:00:00.000Z' });

  it('H : un septième jour d’affilée reste possible avec un avertissement motivable', () => {
    const result = explain({ minRestMinutes: 660, maxWeekMinutes: 2880, mode: 'CYCLE', respectHolidays: true });
    expect(result.eligible).toBe(true);
    // Décision R2 : la semaine travaillée sept jours sur sept n'a plus de repos hebdomadaire.
    expect(result.issues).toEqual([{ code: 'consecutive_days', level: 'warn', message: '7 jours travaillés d’affilée, au-delà du repère de 6 jours.' },
      { code: 'weekly_rest', level: 'warn', message: 'Aucun repos continu d’au moins 35 h, dont 24 h dans la semaine (plus long repos dans la semaine : 17 h).' }]);
    expect(explain({ minRestMinutes: 660, maxWeekMinutes: 2880, consecutiveDaysSeverity: 'BLOCK' }).eligible).toBe(false);
    expect(explain({ minRestMinutes: 660, maxWeekMinutes: 2880, maxConsecutiveDays: 7 }).issues.map((issue) => issue.code)).toEqual(['weekly_rest']);
    expect(explain({ minRestMinutes: 660, maxWeekMinutes: 2880, maxConsecutiveDays: 7, minWeeklyRestMinutes: 0 }).issues).toEqual([]);
  });

  it('la simulation du planning rend le même constat pour la même affectation', () => {
    const toPlanning = (item: ExchangeShift): PlanningShift => ({ ...item, slotCode: 'M', positionCode: 'GENERAL' });
    const s = settings({ slots: [{ code: 'M', label: 'Matin', startMinute: 360, endMinute: 780, endDayOffset: 0, breakMinutes: 20 }], cycle: { anchorDate: '2026-11-02', days: ['M'] } });
    const sim = simulateTeamPlanning({ teamId: TEAM, start: '2026-11-08', end: '2026-11-08', settings: s, members: [member('cand')],
      shifts: [toPlanning({ ...sunday, userId: 'cand' })], neighbouringShifts: assignments.map(toPlanning) });
    // Relecture : sans repère, les deux côtés seraient vides et égaux ; le constat doit exister.
    const explained = explain({ minRestMinutes: 660, maxWeekMinutes: 2880 }).issues;
    expect(explained.map((issue) => issue.code)).toEqual(['consecutive_days', 'weekly_rest']);
    expect(sim.issues.filter((issue) => ['consecutive_days', 'weekly_rest'].includes(issue.code)).map(({ code, level, message }) => ({ code, level, message }))).toEqual(explained);
  });
});

// Relecture du constat R2 : en bureau, une journée continue est découpée en
// deux demi-journées collées à midi. Le repère de pause porte sur le travail
// quotidien (L3121-16) : des services enchaînés sans interruption suffisante
// forment une même période de travail.
describe('constat R2 (relecture) : pause sur des services enchaînés', () => {
  const office = (pmStart: number) => parseTeamPlanningSettings({ ...defaultTeamPlanningSettings('2026-11-02'),
    slots: [{ code: 'AM', label: 'Matin', startMinute: 480, endMinute: 720, endDayOffset: 0, breakMinutes: 0 },
      { code: 'PM', label: 'Après-midi', startMinute: pmStart, endMinute: pmStart + 240, endDayOffset: 0, breakMinutes: 0 }] });
  const officeMember: PlanningMember = { ...member('u1'), schedule: defaultSchedule() };
  const week = (s: TeamPlanningSettings) => {
    const shifts = generateTeamPlanning({ teamId: TEAM, start: '2026-11-02', end: '2026-11-06', settings: s, members: [officeMember],
      assignments: [{ userId: 'u1', startDate: '2026-01-01', endDate: null, offset: 0, positionCode: 'GENERAL' }] });
    expect(shifts).toHaveLength(10);
    return simulateTeamPlanning({ teamId: TEAM, start: '2026-11-02', end: '2026-11-06', settings: s, shifts, members: [officeMember] });
  };

  it('signale huit heures continues découpées en matin 8 h-12 h et après-midi 12 h-16 h, sans bloquer', () => {
    const sim = week(office(720));
    expect(sim.canPublish).toBe(true);
    expect(summary(sim.issues, ['break'])).toEqual(eachDay('2026-11-02', '2026-11-06').map((date) => `warn:break@${date}`));
    expect(sim.issues.find((issue) => issue.code === 'break')!.message).toBe('Services enchaînés sur 8 h sans pause d’au moins 20 minutes consécutives (repère : dès 6 h de travail).');
  });

  it('une coupure de midi d’au moins vingt minutes entre les deux demi-journées compte comme pause', () => {
    expect(summary(week(office(750)).issues, ['break'])).toEqual([]);
    expect(summary(week(office(735)).issues, ['break'])).toEqual(eachDay('2026-11-02', '2026-11-06').map((date) => `warn:break@${date}`));
  });

  it('le remplacement d’un après-midi collé au matin du remplaçant donne le même avertissement', () => {
    const half = (id: string, userId: string, startHour: number): ExchangeShift => ({ id, teamId: TEAM, userId, date: '2026-11-03', startMinute: startHour * 60, endMinute: startHour * 60 + 240,
      endDayOffset: 0, breakMinutes: 0, startsAt: `2026-11-03T${String(startHour - 1).padStart(2, '0')}:00:00.000Z`, endsAt: `2026-11-03T${String(startHour + 3).padStart(2, '0')}:00:00.000Z`,
      timeZone: 'Europe/Paris', requiredSkillIds: [], active: true, published: true, version: 1 });
    const morning = half('am', 'cand', 8);
    const afternoon = half('pm', 'other', 12);
    const result = explainShiftReplacement({ shift: afternoon, candidate: { ...member('cand'), active: true }, assignments: [morning, afternoon],
      rules: { minRestMinutes: 660, maxWeekMinutes: 2880, mode: 'OFFICE', changeNoticeDays: 0 }, now: '2026-10-20T00:00:00.000Z' });
    expect(result.eligible).toBe(true);
    expect(result.issues).toEqual([{ code: 'break', level: 'warn', message: 'Services enchaînés sur 8 h sans pause d’au moins 20 minutes consécutives (repère : dès 6 h de travail).' }]);
  });
});
