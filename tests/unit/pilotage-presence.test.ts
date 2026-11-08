import { describe, expect, it } from 'vitest';
import { defaultSchedule } from '@/server/domain/duration';
import { simulateCoverage } from '@/server/domain/coverage';
import {
  computePilotageWindow,
  summarizePilotageTeamHalf,
  type PilotageMember,
  type PilotageTeam,
} from '@/server/domain/pilotage-presence';

const MONDAY = '2026-09-07';
const team: PilotageTeam = {
  id: 'team-a', name: 'Équipe A', coverageMode: 'WARN', coverageThresholdType: 'ABSOLUTE',
  minimumAvailable: 2, minimumAvailablePercent: 0,
};

function member(id: string, overrides: Partial<PilotageMember> = {}): PilotageMember {
  return {
    id, primaryTeamId: team.id, memberships: [], schedule: defaultSchedule(), requests: [], holidays: new Set(),
    ...overrides,
  };
}

function absence(status = 'PENDING', date = MONDAY) {
  return { status, startDate: date, endDate: date, startPart: 'FULL' as const, endPart: 'FULL' as const };
}

function summarize(members: PilotageMember[], overrides: Partial<Parameters<typeof summarizePilotageTeamHalf>[0]> = {}) {
  return summarizePilotageTeamHalf({ team, members, date: MONDAY, half: 'MORNING', ...overrides });
}

describe('couverture du pilotage par demi-journée', () => {
  it('ne retire jamais deux fois une demande en attente : 2 présents + 1 provisoire respectent le seuil de 2', () => {
    const members = [member('a'), member('b'), member('c', { requests: [absence()] })];
    expect(summarize(members)).toEqual({
      scheduled: 3, available: 2, tentative: 1, away: 0, required: 2, below: false, confirmedBelow: false,
    });
    const simulation = simulateCoverage({
      startDate: MONDAY, endDate: MONDAY, requesterId: 'c',
      members: members.map((entry) => ({
        id: entry.id, displayName: entry.id, schedule: defaultSchedule(),
        absences: entry.requests.map((request) => ({ ...request, status: 'PENDING' as const })),
      })),
      team: { name: team.name, minimumAvailable: 2, mode: 'BLOCK' }, skills: [], sensitivePeriods: [],
    });
    expect(simulation.blocked).toBe(false);
    expect(simulation.days[0].available).toBe(summarize(members).available);
  });

  it('sépare un déficit confirmé d’un risque lié aux demandes en attente', () => {
    const onlyPending = summarize([member('a'), member('b', { requests: [absence()] })]);
    expect(onlyPending).toMatchObject({ available: 1, tentative: 1, below: true, confirmedBelow: false });
    const approved = summarize([member('a'), member('b', { requests: [absence('APPROVED')] })]);
    expect(approved).toMatchObject({ available: 1, away: 1, tentative: 0, below: true, confirmedBelow: true });
  });

  it.each(['CANCELLATION_PENDING', 'SHORTEN_PENDING'])('conserve une absence confirmée pendant %s', (status) => {
    expect(summarize([member('a'), member('b', { requests: [absence(status)] })]))
      .toMatchObject({ available: 1, away: 1, tentative: 0, confirmedBelow: true });
  });

  it('respecte le début et la fin inclusifs des rattachements pour chaque date', () => {
    const future = member('future', {
      primaryTeamId: 'outside',
      memberships: [{ teamId: team.id, startDate: '2026-09-08', endDate: '2026-09-09' }],
    });
    const members = [member('a'), future];
    expect(summarize(members)).toMatchObject({ scheduled: 1, available: 1, below: true });
    expect(summarize(members, { date: '2026-09-08' })).toMatchObject({ scheduled: 2, available: 2, below: false });
    expect(summarize(members, { date: '2026-09-09' })).toMatchObject({ scheduled: 2, available: 2, below: false });
    expect(summarize(members, { date: '2026-09-10' })).toMatchObject({ scheduled: 1, available: 1, below: true });
  });

  it('ne confond pas un rattachement à une autre équipe avec le périmètre simulé', () => {
    const outside = member('outside', {
      primaryTeamId: 'team-b', memberships: [{ teamId: 'team-c', startDate: null, endDate: null }],
    });
    expect(summarize([member('a'), outside])).toMatchObject({ scheduled: 1, available: 1 });
  });

  it('ne double pas un membre principal également rattaché secondairement', () => {
    const same = member('a', { memberships: [{ teamId: team.id, startDate: null, endDate: null }] });
    expect(summarize([same, same])).toMatchObject({ scheduled: 1, available: 1 });
  });

  it('recalcule le seuil en pourcentage selon le temps partiel et les fériés du site', () => {
    const morningsOnly = defaultSchedule().map((day) => ({ ...day, afternoonWorking: false }));
    const members = [
      member('a'),
      member('b', { requests: [absence('APPROVED')] }),
      member('part-time', { schedule: morningsOnly }),
      member('holiday', { holidays: new Set([MONDAY]) }),
    ];
    const percentTeam = { ...team, coverageThresholdType: 'PERCENT' as const, minimumAvailablePercent: 60 };
    expect(summarize(members, { team: percentTeam })).toMatchObject({ scheduled: 3, required: 2, available: 2, below: false });
    expect(summarize(members, { team: percentTeam, half: 'AFTERNOON' }))
      .toMatchObject({ scheduled: 2, required: 2, available: 1, below: true, confirmedBelow: true });
  });

  it('ne signale pas de déficit quand aucun travail n’est prévu ou que les règles sont désactivées', () => {
    expect(summarize([member('a')], { date: '2026-09-12' })).toMatchObject({ scheduled: 0, below: false });
    expect(summarize([member('a', { holidays: new Set([MONDAY]) })])).toMatchObject({ scheduled: 0, below: false });
    expect(summarize([member('a')], { team: { ...team, coverageMode: 'OFF' } })).toMatchObject({ required: 0, below: false });
  });

  it('réserve une absence du matin au seul créneau affecté', () => {
    const morning = { ...absence('APPROVED'), startPart: 'MORNING' as const, endPart: 'MORNING' as const };
    const members = [member('a'), member('b', { requests: [morning] })];
    expect(summarize(members)).toMatchObject({ away: 1, below: true });
    expect(summarize(members, { half: 'AFTERNOON' })).toMatchObject({ away: 0, available: 2, below: false });
  });
});

describe('fenêtre de pilotage et créneaux sous tension', () => {
  it('applique le rattachement daté au graphique et à la grille, sans doubler le multi-équipe', () => {
    const future = member('future', {
      primaryTeamId: null,
      memberships: [{ teamId: team.id, startDate: '2026-09-08', endDate: '2026-09-08' }],
    });
    const common = member('common', { memberships: [{ teamId: 'team-b', startDate: null, endDate: null }] });
    const window = computePilotageWindow({
      teams: [team, { ...team, id: 'team-b' }], members: [common, future], start: MONDAY, end: '2026-09-09',
    });
    expect(window.presenceDays.map((day) => day.scheduled)).toEqual([1, 2, 1]);
    expect(window.memberHalves.get('future')).toEqual([
      { morning: 'outside_membership', afternoon: 'outside_membership' },
      { morning: 'present', afternoon: 'present' },
      { morning: 'outside_membership', afternoon: 'outside_membership' },
    ]);
  });

  it('ordonne tous les créneaux à risque dans les 14 jours et ignore ceux hors fenêtre', () => {
    const window = computePilotageWindow({
      teams: [team],
      members: [member('a'), member('b', { requests: [
        absence('APPROVED', '2026-09-09'), absence('PENDING', '2026-09-08'), absence('APPROVED', '2026-09-21'),
      ] })],
      start: MONDAY, end: '2026-09-20',
    });
    expect(window.dates).toHaveLength(14);
    expect(window.riskSlots.map((slot) => [slot.date, slot.half, slot.confirmedBelow])).toEqual([
      ['2026-09-08', 'MORNING', false], ['2026-09-08', 'AFTERNOON', false],
      ['2026-09-09', 'MORNING', true], ['2026-09-09', 'AFTERNOON', true],
    ]);
  });

  it('retourne un état vide exploitable sans équipe ni membre', () => {
    const window = computePilotageWindow({ teams: [], members: [], start: MONDAY, end: MONDAY });
    expect(window.riskSlots).toEqual([]);
    expect(window.teamDays).toEqual([]);
    expect(window.presenceDays[0]).toMatchObject({ scheduled: 0, present: 0, tentative: 0, away: 0 });
  });
});
