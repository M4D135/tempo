import { describe, expect, it } from 'vitest';
import { addDays } from '@/lib/dates';
import { defaultSchedule } from '@/server/domain/duration';
import { defaultTeamPlanningSettings, simulateTeamPlanning } from '@/server/domain/team-planning';
import { explainShiftReplacement, explainShiftSwap, nextShiftSwapStatus, summarizeShiftEquity,
  swapInvalidationReason,
  type ExchangeMember, type ExchangeShift } from '@/server/domain/shift-exchanges';

const date = '2030-01-07';
const now = '2030-01-01T12:00:00Z';
// Constat R6 : ces cas ne portent pas sur la prévenance (services six jours après `now`).
const rules = { minRestMinutes: 660, maxWeekMinutes: 2880, changeNoticeDays: 0 };
function member(id = 'b', overrides: Partial<ExchangeMember> = {}): ExchangeMember {
  return { id, active: true, primaryTeamId: 'team', memberships: [], skillIds: ['skill'],
    schedule: defaultSchedule(), holidays: new Set(), requests: [], ...overrides };
}
function shift(overrides: Partial<ExchangeShift> = {}): ExchangeShift {
  const value = { id: 'a-shift', teamId: 'team', userId: 'a', date, startMinute: 480, endMinute: 960,
    endDayOffset: 0, breakMinutes: 30, requiredSkillIds: ['skill'], active: true, published: true, version: 1,
    startsAt: `${date}T08:00:00Z`, endsAt: `${date}T16:00:00Z`, timeZone: 'UTC', ...overrides };
  return value;
}
function explain(candidate = member(), changes: Partial<Parameters<typeof explainShiftReplacement>[0]> = {}) {
  return explainShiftReplacement({ shift: shift(), candidate, assignments: [], rules, now, ...changes });
}
const codes = (result: ReturnType<typeof explain>) => result.issues.map((issue) => issue.code);

describe('remplacement expliqué', () => {
  it('autorise un détenteur actif rattaché, sans conflit, et expose sa charge nette', () => {
    expect(explain()).toEqual({ eligible: true, issues: [], weekMinutesAfter: 450 });
  });
  it('refuse un créneau inactif, non publié ou commencé', () => {
    expect(codes(explain(member(), { shift: shift({ active: false }) }))).toContain('unpublished');
    expect(codes(explain(member(), { shift: shift({ published: false }) }))).toContain('unpublished');
    expect(codes(explain(member(), { now: `${date}T08:00:00Z` }))).toContain('started');
  });
  it('contrôle les compétences et le rattachement jusqu’à la fin du poste de nuit', () => {
    const night = shift({ startMinute: 1320, endMinute: 360, endDayOffset: 1,
      startsAt: `${date}T22:00:00Z`, endsAt: `${addDays(date, 1)}T06:00:00Z` });
    const temporary = member('b', { primaryTeamId: null, memberships: [{ teamId: 'team', startDate: date, endDate: date }] });
    expect(codes(explain(temporary, { shift: night }))).toContain('outside_team');
    expect(codes(explain(member('b', { skillIds: [] })))).toEqual(['missing_skill']);
    expect(codes(explain(member('b', { active: false })))).toEqual(['inactive_user']);
    expect(explain({ ...temporary, memberships: [{ teamId: 'team', startDate: date, endDate: addDays(date, 1) }] }, { shift: night }).eligible).toBe(true);
  });
  it('un poste finissant à minuit n’exige pas un rattachement le lendemain', () => {
    const temporary = member('b', { primaryTeamId: null, memberships: [{ teamId: 'team', startDate: date, endDate: date }] });
    expect(explain(temporary, { shift: shift({ startMinute: 960, endMinute: 0, endDayOffset: 1,
      startsAt: `${date}T16:00:00Z`, endsAt: `${addDays(date, 1)}T00:00:00Z` }) }).eligible).toBe(true);
  });
  it.each(['APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING', 'PENDING', 'CHANGES_REQUESTED'])('ne promet pas un échange pendant une absence %s', (status) => {
    const candidate = member('b', { requests: [{ status, startDate: addDays(date, 1), endDate: addDays(date, 1), startPart: 'MORNING', endPart: 'MORNING' }] });
    const result = explain(candidate, { shift: shift({ startMinute: 1320, endMinute: 360, endDayOffset: 1,
      startsAt: `${date}T22:00:00Z`, endsAt: `${addDays(date, 1)}T06:00:00Z` }) });
    expect(result.eligible).toBe(false);
    expect(codes(result)).toEqual([['PENDING', 'CHANGES_REQUESTED'].includes(status) ? 'pending_absence' : 'absence']);
    expect(explain(candidate).eligible).toBe(true);
  });
  it('distingue bureau à temps partiel, cycle et respect des fériés configuré', () => {
    const partTime = member('b', { schedule: defaultSchedule().map((day) => ({ ...day, afternoonWorking: false })) });
    // Règle du planning (constat G4) : la demi-journée de début du service.
    const afternoon = shift({ startMinute: 780, endMinute: 1020, startsAt: `${date}T13:00:00Z`, endsAt: `${date}T17:00:00Z` });
    expect(codes(explain(partTime, { shift: afternoon, rules: { ...rules, mode: 'OFFICE' } }))).toContain('not_scheduled');
    expect(explain(partTime, { rules: { ...rules, mode: 'OFFICE' } }).eligible).toBe(true);
    expect(explain(partTime, { rules: { ...rules, mode: 'CYCLE' } }).eligible).toBe(true);
    const holiday = member('b', { holidays: new Set([date]) });
    expect(codes(explain(holiday, { rules: { ...rules, respectHolidays: true } }))).toContain('not_scheduled');
    expect(explain(holiday).eligible).toBe(true);
  });
  // Constat G4 : un seul prédicat ; la nuit garde la date de son début.
  it('un service publiable sans alerte reste remplaçable à attributs identiques', () => {
    const holidays = new Set(['2030-11-01']);
    // Constat R2 : une nuit de 8 h comporte sa pause de 20 minutes pour rester sans alerte.
    const night = shift({ date: '2030-10-31', startMinute: 1320, endMinute: 360, endDayOffset: 1, breakMinutes: 20, requiredSkillIds: [], startsAt: '2030-10-31T22:00:00Z', endsAt: '2030-11-01T06:00:00Z' });
    const settings = { ...defaultTeamPlanningSettings('2030-10-01', 'UTC'), mode: 'CYCLE' as const, respectHolidays: true,
      slots: [{ code: 'N', label: 'Nuit', startMinute: 1320, endMinute: 360, endDayOffset: 1 as const, breakMinutes: 20 }],
      positions: [{ code: 'GENERAL', label: 'Poste', skillIds: [], minimumBySlot: { N: 0 } }], cycle: { anchorDate: '2030-10-01', days: ['N'] } };
    const holder = { id: 'a', primaryTeamId: 'team', memberships: [], schedule: defaultSchedule(), holidays, requests: [], skillIds: [] };
    const planned = simulateTeamPlanning({ teamId: 'team', start: night.date, end: night.date, settings, members: [holder], shifts: [{ ...night, slotCode: 'N', positionCode: 'GENERAL' }] });
    expect(planned.issues.filter((issue) => issue.userId === 'a')).toEqual([]);
    const replaced = explainShiftReplacement({ shift: night, candidate: member('b', { holidays, skillIds: [] }), assignments: [], rules: { ...rules, mode: 'CYCLE', respectHolidays: true }, now });
    expect(replaced).toMatchObject({ eligible: true, issues: [] });
  });
  it('contrôle chevauchement et repos sur toutes les équipes, mais ignore brouillons et doublons', () => {
    const other = shift({ id: 'other', teamId: 'other-team', userId: 'b' });
    expect(codes(explain(member(), { assignments: [other] }))).toContain('overlap');
    expect(explain(member(), { assignments: [{ ...other, active: false }] }).eligible).toBe(true);
    const previous = shift({ id: 'previous', userId: 'b', date: addDays(date, -1), startMinute: 1080, endMinute: 0, endDayOffset: 1,
      startsAt: '2030-01-06T18:00:00Z', endsAt: `${date}T00:00:00Z` });
    expect(codes(explain(member(), { assignments: [previous, previous] }))).toEqual(['rest']);
  });
  it('utilise le repos réel et la durée réelle lors du passage à l’heure d’été', () => {
    const night = shift({ date: '2030-03-30', startMinute: 1320, endMinute: 360, endDayOffset: 1, timeZone: 'Europe/Paris',
      startsAt: '2030-03-30T21:00:00Z', endsAt: '2030-03-31T04:00:00Z' });
    expect(explain(member(), { shift: night }).weekMinutesAfter).toBe(390);
    const next = shift({ id: 'next', userId: 'b', date: '2030-03-31', startMinute: 17 * 60, endMinute: 23 * 60,
      startsAt: '2030-03-31T15:00:00Z', endsAt: '2030-03-31T21:00:00Z' });
    expect(explain(member(), { shift: night, assignments: [next] }).eligible).toBe(true);
    expect(codes(explain(member(), { shift: night, assignments: [{ ...next, startsAt: '2030-03-31T14:59:00Z' }] }))).toContain('rest');
  });
  it('ne confond pas la pause de midi des deux demi-journées de bureau avec un repos entre services', () => {
    const morning = shift({ startMinute: 540, endMinute: 720, startsAt: `${date}T09:00:00Z`, endsAt: `${date}T12:00:00Z`, breakMinutes: 0 });
    const afternoon = shift({ id: 'afternoon', userId: 'b', startMinute: 780, endMinute: 1020, startsAt: `${date}T13:00:00Z`, endsAt: `${date}T17:00:00Z`, breakMinutes: 0 });
    expect(explain(member(), { shift: morning, assignments: [afternoon], rules: { ...rules, mode: 'OFFICE' } })).toMatchObject({ eligible: true, weekMinutesAfter: 420 });
    expect(codes(explain(member(), { shift: morning, assignments: [afternoon], rules: { ...rules, mode: 'CYCLE' } }))).toContain('rest');
  });
  it('calcule le plafond sur les minutes nettes de la semaine de début, sans compter un doublon', () => {
    const other = shift({ id: 'other', userId: 'b', date: addDays(date, 2), startsAt: '2030-01-09T08:00:00Z', endsAt: '2030-01-09T16:00:00Z' });
    const result = explain(member(), { assignments: [other, other], rules: { ...rules, maxWeekMinutes: 899 } });
    expect(result.weekMinutesAfter).toBe(900);
    expect(codes(result)).toEqual(['weekly_limit']);
  });
});

describe('échange à double accord', () => {
  const requested = shift({ id: 'b-shift', userId: 'b', date: addDays(date, 2), startsAt: '2030-01-09T08:00:00Z', endsAt: '2030-01-09T16:00:00Z' });
  function swap(changes: Partial<Parameters<typeof explainShiftSwap>[0]> = {}) {
    return explainShiftSwap({ offered: shift(), requested, requester: member('a'), recipient: member('b'), assignments: [shift(), requested], rules, now, ...changes });
  }
  it('simule les deux nouvelles affectations en retirant les deux anciennes', () => {
    expect(swap()).toMatchObject({ eligible: true, requester: { weekMinutesAfter: 450 }, recipient: { weekMinutesAfter: 450 } });
  });
  it('refuse échange avec soi, autre équipe et possession devenue obsolète', () => {
    expect(swap({ recipient: member('a') })).toMatchObject({ eligible: false, distinct: false });
    expect(swap({ requested: { ...requested, teamId: 'outside' } })).toMatchObject({ eligible: false, sameTeam: false });
    expect(swap({ offered: shift({ userId: 'changed' }) })).toMatchObject({ eligible: false, owned: false });
  });
  it('applique chaque configuration datée au créneau reçu', () => {
    expect(swap({ requestedRules: { ...rules, maxWeekMinutes: 449 } })).toMatchObject({ eligible: false, requester: { eligible: false }, recipient: { eligible: true } });
  });
  it('impose accord pair avant manager et rend les décisions terminales', () => {
    expect(() => nextShiftSwapStatus('PEER_PENDING', 'manager_approve')).toThrow();
    expect(nextShiftSwapStatus('PEER_PENDING', 'peer_accept')).toBe('MANAGER_PENDING');
    expect(nextShiftSwapStatus('MANAGER_PENDING', 'manager_approve')).toBe('APPROVED');
    expect(() => nextShiftSwapStatus('APPROVED', 'cancel')).toThrow();
    expect(nextShiftSwapStatus('PEER_PENDING', 'peer_decline')).toBe('DECLINED');
    expect(nextShiftSwapStatus('MANAGER_PENDING', 'cancel')).toBe('CANCELLED');
    expect(nextShiftSwapStatus('MANAGER_PENDING', 'peer_retract')).toBe('DECLINED');
    for (const state of ['PEER_PENDING', 'APPROVED', 'DECLINED', 'CANCELLED', 'STALE'] as const) {
      expect(() => nextShiftSwapStatus(state, 'peer_retract')).toThrow();
    }
    expect(() => nextShiftSwapStatus('STALE', 'peer_accept')).toThrow();
  });
});

describe('validité de la proposition figée', () => {
  const offered = { ...shift(), organizationId: 'org' };
  const requested = { ...shift({ userId: 'b', startsAt: '2030-01-08T08:00:00Z' }), organizationId: 'org' };
  const swap = { organizationId: 'org', teamId: 'team', requesterId: 'a', recipientId: 'b', offeredShiftVersion: 1, requestedShiftVersion: 1 };
  it('expire exactement au premier début, quel que soit le sens de la proposition', () => {
    expect(swapInvalidationReason(swap, offered, requested, new Date('2030-01-07T07:59:59.999Z'))).toBeNull();
    expect(swapInvalidationReason(swap, offered, requested, new Date('2030-01-07T08:00:00Z'))).toBe('STARTED');
    expect(swapInvalidationReason(swap, { ...offered, startsAt: '2030-01-09T08:00:00Z' }, requested, new Date('2030-01-08T08:00:00Z'))).toBe('STARTED');
  });
  it.each([{ version: 2 }, { active: false }, { published: false }, { userId: 'other' }, { teamId: 'other' }, { organizationId: 'other' }])(
    'distingue une offre modifiée : %j', (change) => {
      expect(swapInvalidationReason(swap, { ...offered, ...change }, requested, new Date(now))).toBe('MODIFIED');
    },
  );
});

describe('lecture équité descriptive', () => {
  // Constat G7 : nuit = au moins 3 h dans 22 h–6 h ; absences confirmées et
  // services d'avant la fenêtre de la personne exclus.
  it('ne compte pas un matin comme une nuit, ni un service couvert par une absence confirmée', () => {
    const at = (day: string, minute: number) => new Date(Date.parse(`${day}T00:00:00Z`) + minute * 60_000).toISOString();
    const morning = shift({ id: 'morning', startMinute: 300, endMinute: 780, startsAt: at(date, 300), endsAt: at(date, 780) });
    const late = shift({ id: 'late', date: '2030-01-08', startMinute: 1260, endMinute: 300, endDayOffset: 1, startsAt: at('2030-01-08', 1260), endsAt: at('2030-01-09', 300) });
    const covered = shift({ id: 'covered', date: '2030-01-10', startMinute: 1320, endMinute: 360, endDayOffset: 1, startsAt: at('2030-01-10', 1320), endsAt: at('2030-01-11', 360) });
    const early = shift({ id: 'early', date: '2030-01-03', startMinute: 1320, endMinute: 360, endDayOffset: 1, startsAt: at('2030-01-03', 1320), endsAt: at('2030-01-04', 360) });
    const requestsByUser = new Map([['a', [{ startDate: '2030-01-10', endDate: '2030-01-11', startPart: 'FULL' as const, endPart: 'FULL' as const, status: 'APPROVED' }]]]);
    expect(summarizeShiftEquity({ assignments: [morning, late, covered, early], userIds: ['a'], start: '2030-01-01', end: '2030-01-20', requestsByUser, startByUser: new Map([['a', date]]) }))
      .toEqual([{ userId: 'a', shifts: 2, minutes: 2 * 450, nights: 1, weekends: 0 }]);
  });

  it('compte les nuits, week-ends et minutes publiées sans doublons, hors fenêtre ni brouillons', () => {
    const fridayNight = shift({ date: '2030-01-11', startMinute: 1320, endMinute: 360, endDayOffset: 1,
      startsAt: '2030-01-11T22:00:00Z', endsAt: '2030-01-12T06:00:00Z' });
    const assignments = [fridayNight, fridayNight, shift({ id: 'draft', active: false }), shift({ id: 'past', date: '2029-12-31' })];
    expect(summarizeShiftEquity({ assignments, userIds: ['a', 'b', 'a'], start: date, end: '2030-01-20' })).toEqual([
      { userId: 'a', shifts: 1, minutes: 450, nights: 1, weekends: 1 },
      { userId: 'b', shifts: 0, minutes: 0, nights: 0, weekends: 0 },
    ]);
  });
});
