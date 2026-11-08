import { describe, expect, it } from 'vitest';
import { addDays } from '@/lib/dates';
import { defaultTeamPlanningSettings, parseTeamPlanningSettings, simulateTeamPlanning, type PlanningMember, type PlanningShift, type TeamPlanningSettings } from '@/server/domain/team-planning';
import { explainShiftReplacement, explainShiftSwap, type ExchangeMember, type ExchangeShift } from '@/server/domain/shift-exchanges';

// Constat R6 (rapport H §B.2-7) : délai de prévenance optionnel, sept jours
// par défaut (L3121-47), et alerte motivée quand un service publié change
// dans cette fenêtre. Aucun blocage : un motif est demandé.
const TEAM = 'team-1';
const now = '2030-01-01T12:00:00.000Z';
const member = (id: string): PlanningMember => ({ id, primaryTeamId: TEAM, memberships: [], schedule: null, holidays: new Set(), requests: [], skillIds: [] });
// Ancien paramétrage : aucune clé de prévenance enregistrée.
const legacy = (over: Partial<TeamPlanningSettings> = {}) => parseTeamPlanningSettings({ ...defaultTeamPlanningSettings('2030-01-01', 'UTC'), mode: 'CYCLE', respectHolidays: false, coverageWeekdays: [1, 2, 3, 4, 5, 6, 7],
  slots: [{ code: 'D', label: 'Journée', startMinute: 480, endMinute: 960, endDayOffset: 0, breakMinutes: 30 }],
  positions: [{ code: 'GENERAL', label: 'Poste', skillIds: [], minimumBySlot: { D: 0 } }], cycle: { anchorDate: '2030-01-01', days: ['D'] }, ...over });
const shift = (id: string, userId: string, date: string, startHour = 8): PlanningShift => ({ id, teamId: TEAM, userId, date, slotCode: 'D', positionCode: 'GENERAL',
  startMinute: startHour * 60, endMinute: startHour * 60 + 480, endDayOffset: 0, breakMinutes: 30, requiredSkillIds: [], timeZone: 'UTC',
  startsAt: `${date}T${String(startHour).padStart(2, '0')}:00:00.000Z`, endsAt: `${date}T${String(startHour + 8).padStart(2, '0')}:00:00.000Z` });
const near = '2030-01-04';
const far = '2030-01-10';

function simulate(previous: PlanningShift[], next: PlanningShift[], settings = legacy(), publishedDates = new Set([near, far])) {
  return simulateTeamPlanning({ teamId: TEAM, start: near, end: far, settings, members: [member('a'), member('b')], shifts: next,
    changeNotice: { previous, publishedDates, now } });
}
const notices = (issues: readonly { code: string; level: string; date: string; userId?: string }[]) =>
  issues.filter((issue) => issue.code === 'short_notice').map((issue) => `${issue.level}:${issue.userId}@${issue.date}`);

describe('constat R6 : services publiés modifiés dans le délai de prévenance', () => {
  it('avertit pour un service déplacé à moins de sept jours, sans bloquer, et rien pour un service inchangé', () => {
    const published = [shift('p1', 'a', near), shift('p2', 'a', far)];
    const sim = simulate(published, [shift('d1', 'a', near, 9), shift('d2', 'a', far)]);
    expect(sim.canPublish).toBe(true);
    expect(notices(sim.issues)).toEqual([`warn:a@${near}`]);
    expect(sim.issues.find((issue) => issue.code === 'short_notice')).toMatchObject({ shiftId: 'd1',
      message: 'Service publié modifié moins de 7 jours avant son début (délai de prévenance réglé pour l’équipe). Prévenez la personne et indiquez le motif de ce changement.' });
    expect(notices(simulate(published, [shift('d1', 'a', near), shift('d2', 'a', far)]).issues)).toEqual([]);
  });

  it('compte un service retiré, réattribué ou ajouté sur une date déjà publiée', () => {
    expect(notices(simulate([shift('p1', 'a', near)], []).issues)).toEqual([`warn:a@${near}`]);
    expect(notices(simulate([shift('p1', 'a', near)], [shift('d1', 'b', near)]).issues)).toEqual([`warn:a@${near}`, `warn:b@${near}`]);
    expect(notices(simulate([], [shift('d1', 'b', near)]).issues)).toEqual([`warn:b@${near}`]);
    // La personne ajoutée sur une date déjà publiée voit son planning changer.
    expect(simulate([], [shift('d1', 'b', near)]).issues.find((issue) => issue.code === 'short_notice')!.message).toContain('Service publié modifié moins de 7 jours');
  });

  it('ignore un changement au-delà du délai ; le délai se règle et zéro le désactive', () => {
    expect(notices(simulate([shift('p2', 'a', far)], [shift('d2', 'a', far, 9)]).issues)).toEqual([]);
    expect(notices(simulate([shift('p2', 'a', far)], [shift('d2', 'a', far, 9)], legacy({ changeNoticeDays: 14 })).issues)).toEqual([`warn:a@${far}`]);
    expect(notices(simulate([shift('p1', 'a', near)], [shift('d1', 'a', near, 9)], legacy({ changeNoticeDays: 0 })).issues)).toEqual([]);
  });
});

// Décision de David sur le constat R6 (rapport H §A, D3171-5) : une première
// publication dans le délai de prévenance demande aussi un motif, avec son
// propre libellé. Le délai se compte en dates civiles du fuseau de l'équipe,
// d'aujourd'hui inclus à aujourd'hui + délai exclu ; une date passée
// (régularisation) n'alerte pas.
describe('décision R6 : première publication dans le délai de prévenance', () => {
  const firstPublication = 'Service publié moins de 7 jours avant son début (première publication, délai de prévenance réglé pour l’équipe). Prévenez la personne et indiquez le motif de cette publication tardive.';
  /** Première publication d'une période d'un jour : aucune date publiée, aucun service publié. */
  const publish = (date: string, settings = legacy(), startHour = 8, at = now) => simulateTeamPlanning({ teamId: TEAM, start: date, end: date, settings, members: [member('a')],
    shifts: [shift('d1', 'a', date, startHour)], changeNotice: { previous: [], publishedDates: new Set(), now: at } });

  it('avertit à J+2 avec un libellé distinct, rattaché au service, sans bloquer', () => {
    const sim = publish('2030-01-03');
    expect(sim.canPublish).toBe(true);
    expect(sim.issues.filter((issue) => issue.code === 'short_notice')).toEqual([{ code: 'short_notice', level: 'warn', date: '2030-01-03', userId: 'a', shiftId: 'd1', firstPublication: true, message: firstPublication }]);
  });

  it('compte d’aujourd’hui inclus à aujourd’hui + délai exclu, en dates civiles', () => {
    expect(notices(publish('2030-01-01', legacy(), 14).issues)).toEqual(['warn:a@2030-01-01']);
    expect(notices(publish('2030-01-07').issues)).toEqual(['warn:a@2030-01-07']);
    // Le 8 janvier à 8 h tombe avant l'échéance horaire de la modification (12 h), mais pas dans les dates du délai.
    expect(notices(publish('2030-01-08').issues)).toEqual([]);
    expect(notices(publish('2030-01-10').issues)).toEqual([]);
  });

  it('n’alerte ni pour une date passée (régularisation) ni avec un délai réglé à zéro ; un délai plus long s’applique', () => {
    expect(notices(publish('2029-12-31').issues)).toEqual([]);
    expect(notices(publish('2030-01-03', legacy({ changeNoticeDays: 0 })).issues)).toEqual([]);
    expect(notices(publish('2030-01-10', legacy({ changeNoticeDays: 14 })).issues)).toEqual(['warn:a@2030-01-10']);
    expect(publish('2030-01-10', legacy({ changeNoticeDays: 14 })).issues.find((issue) => issue.code === 'short_notice')!.message).toContain('publié moins de 14 jours avant son début');
  });

  it('suit la date civile du fuseau de l’équipe', () => {
    // 3 h UTC le 1er janvier : il est encore le 31 décembre à New York.
    const newYork = legacy({ timezone: 'America/New_York' });
    expect(notices(publish('2030-01-07', newYork, 8, '2030-01-01T03:00:00.000Z').issues)).toEqual([]);
    expect(notices(publish('2030-01-06', newYork, 8, '2030-01-01T03:00:00.000Z').issues)).toEqual(['warn:a@2030-01-06']);
    expect(notices(publish('2030-01-07', legacy(), 8, '2030-01-01T03:00:00.000Z').issues)).toEqual(['warn:a@2030-01-07']);
  });

  it('un service qui avait déjà une version publiée pour la même personne et la même date n’est pas une première publication', () => {
    expect(notices(simulate([shift('p1', 'a', near)], [shift('d1', 'a', near)], legacy(), new Set()).issues)).toEqual([]);
    const moved = simulate([shift('p1', 'a', near)], [shift('d1', 'a', near, 9)]).issues.filter((issue) => issue.code === 'short_notice');
    expect(moved).toEqual([expect.objectContaining({ userId: 'a', date: near, message: expect.stringContaining('Service publié modifié') })]);
    expect(moved[0]).not.toHaveProperty('firstPublication');
    // Une autre personne publiée pour la première fois le même jour reçoit son propre constat.
    expect(notices(simulate([shift('p1', 'a', near)], [shift('d1', 'a', near), shift('d2', 'b', near)], legacy(), new Set()).issues)).toEqual([`warn:b@${near}`]);
  });

  it('un échange accepté par les deux personnes reste exclu du délai', () => {
    const exchange = (date: string, userId: string): ExchangeShift => ({ ...shift(`${userId}-${date}`, userId, date), active: true, published: true, version: 1 });
    const offered = exchange('2030-01-03', 'a');
    const requested = exchange('2030-01-04', 'b');
    const swap = explainShiftSwap({ offered, requested, requester: { ...member('a'), active: true }, recipient: { ...member('b'), active: true }, assignments: [offered, requested],
      rules: { minRestMinutes: 660, maxWeekMinutes: 2880, mode: 'CYCLE' }, now });
    expect([...swap.requester.issues, ...swap.recipient.issues].map((issue) => issue.code)).not.toContain('short_notice');
  });
});

describe('constat R6 : remplacement d’un service publié dans le délai de prévenance', () => {
  const exchange = (date: string, userId = 'a', id = `${userId}-${date}`): ExchangeShift => ({ ...shift(id, userId, date), active: true, published: true, version: 1 });
  const candidate: ExchangeMember = { ...member('b'), active: true };
  const rules = { minRestMinutes: 660, maxWeekMinutes: 2880, mode: 'CYCLE' as const };

  it('avertit et demande un motif quand le service commence dans moins de sept jours', () => {
    const result = explainShiftReplacement({ shift: exchange(near), candidate, assignments: [], rules, now });
    expect(result.eligible).toBe(true);
    expect(result.issues).toEqual([{ code: 'short_notice', level: 'warn',
      message: 'Ce service commence dans moins de 7 jours : le remplacement intervient dans le délai de prévenance réglé pour l’équipe. Prévenez les personnes concernées et indiquez le motif de ce changement.' }]);
    expect(explainShiftReplacement({ shift: exchange(far), candidate, assignments: [], rules, now }).issues).toEqual([]);
    expect(explainShiftReplacement({ shift: exchange(near), candidate, assignments: [], rules: { ...rules, changeNoticeDays: 0 }, now }).issues).toEqual([]);
  });

  it('un échange demandé et accepté par les deux personnes n’est pas un changement imposé', () => {
    const offered = exchange(near, 'a');
    const requested = exchange(addDays(near, 1), 'b');
    const swap = explainShiftSwap({ offered, requested, requester: { ...member('a'), active: true }, recipient: candidate, assignments: [offered, requested], rules, now });
    expect(swap.eligible).toBe(true);
    expect([...swap.requester.issues, ...swap.recipient.issues]).toEqual([]);
  });
});
