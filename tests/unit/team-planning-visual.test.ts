import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { defaultTeamPlanningSettings, generateTeamPlanning, simulateTeamPlanning, type PlanningMember, type PlanningShift, type TeamPlanningSettings } from '@/server/domain/team-planning';
import { addDays } from '@/lib/dates';
import { civilTimeToInstant } from '@/lib/shift-time';
import { resolveDraftShiftTiming } from '@/server/domain/team-planning-edit';
import { suggestDraftShiftReplacements } from '@/server/domain/team-planning-replacements';
import { DraftBoard, draftBoardPeople, draftMoveInput } from '@/app/(app)/planning-equipe/draft-board';

vi.mock('@/app/(app)/planning-equipe/actions', () => ({ suggestPlanningDraftReplacementsAction: vi.fn() }));
const date = '2030-04-08';
const member: PlanningMember = { id: 'owner', primaryTeamId: 'team', memberships: [], schedule: null, holidays: new Set(), requests: [], skillIds: [] };
const settings = defaultTeamPlanningSettings(date);
const revisions = [{ version: 1, effectiveFrom: date, settings }];
const shifts = generateTeamPlanning({ teamId: 'team', start: date, end: date, settings, members: [member], assignments: [] });
const serial = shifts.map((shift) => ({ ...shift, plannedBreaks: [...shift.plannedBreaks ?? []], version: 1, userName: 'Élodie Test', slotLabel: settings.slots.find((slot) => slot.code === shift.slotCode)!.label, positionLabel: 'Équipe', startsAt: new Date(shift.startsAt).toISOString(), endsAt: new Date(shift.endsAt).toISOString() }));

describe('horaires ponctuels et couverture réelle', () => {
  it('garde les horaires configurés en l’absence d’exception', () => {
    expect(resolveDraftShiftTiming(settings, settings.slots[0], date)).toMatchObject({ startMinute: 540, endMinute: 720, breakMinutes: 0, timeZone: 'Europe/Paris' });
  });
  it.each([NaN, 15.5, -1, 241])('refuse une pause invalide %s', (breakMinutes) => {
    expect(() => resolveDraftShiftTiming(settings, settings.slots[0], date, { startMinute: 540, endMinute: 720, endDayOffset: 0, breakMinutes })).toThrow();
  });
  it('rejette une exception bureau qui traverse midi ou change de demi-journée', () => {
    expect(() => resolveDraftShiftTiming(settings, settings.slots[0], date, { startMinute: 660, endMinute: 780, endDayOffset: 0, breakMinutes: 0 })).toThrow('demi-journée');
    expect(() => resolveDraftShiftTiming(settings, settings.slots[0], date, { startMinute: 780, endMinute: 840, endDayOffset: 0, breakMinutes: 0 })).toThrow('demi-journée');
  });
  it('vérifie la pause sur la durée réelle au changement d’heure', () => {
    const cycle = { ...settings, mode: 'CYCLE' as const };
    expect(() => resolveDraftShiftTiming(cycle, settings.slots[0], '2030-03-31', { startMinute: 90, endMinute: 210, endDayOffset: 0, breakMinutes: 60 })).toThrow('durée réelle');
    expect(() => resolveDraftShiftTiming(cycle, settings.slots[0], '2030-03-31', { startMinute: 150, endMinute: 300, endDayOffset: 0, breakMinutes: 0 })).toThrow();
  });
  it('un service raccourci ne couvre pas un créneau complet', () => {
    const changed = { ...shifts[0], ...resolveDraftShiftTiming(settings, settings.slots[0], date, { startMinute: 600, endMinute: 720, endDayOffset: 0, breakMinutes: 0 }) };
    const result = simulateTeamPlanning({ teamId: 'team', start: date, end: date, settings: { ...settings, coverageMode: 'BLOCK' }, members: [member], shifts: [changed, shifts[1]] });
    expect(result.coverage.find((row) => row.slotCode === 'AM')).toMatchObject({ available: 0, assigned: 1, confirmedBelow: true });
    expect(result.canPublish).toBe(false);
  });
  it('un service prolongé continue à couvrir tout le créneau', () => {
    const changed = { ...shifts[0], ...resolveDraftShiftTiming(settings, settings.slots[0], date, { startMinute: 480, endMinute: 720, endDayOffset: 0, breakMinutes: 15 }) };
    const result = simulateTeamPlanning({ teamId: 'team', start: date, end: date, settings, members: [member], shifts: [changed, shifts[1]] });
    expect(result.coverage.find((row) => row.slotCode === 'AM')).toMatchObject({ available: 1 });
  });
  it('signale un ancien poste supprimé et une compétence désormais requise', () => {
    const removed = simulateTeamPlanning({ teamId: 'team', start: date, end: date, settings, members: [member], shifts: [{ ...shifts[0], positionCode: 'REMOVED' }] });
    expect(removed.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'unknown_slot', level: 'block' })]));
    const qualified = { ...settings, positions: [{ ...settings.positions[0], skillIds: ['new-skill'] }] };
    const result = simulateTeamPlanning({ teamId: 'team', start: date, end: date, settings: qualified, members: [member], shifts });
    expect(result.issues.some((issue) => issue.code === 'missing_skill')).toBe(true);
  });
});

describe('couverture continue par relais', () => {
  const daySettings: TeamPlanningSettings = { ...settings, mode: 'CYCLE', respectHolidays: false, coverageMode: 'BLOCK',
    coverageWeekdays: [1, 2, 3, 4, 5, 6, 7], minRestMinutes: 0,
    slots: [{ code: 'DAY', label: 'Journée', startMinute: 540, endMinute: 1020, endDayOffset: 0, breakMinutes: 0 }],
    positions: [{ code: 'GENERAL', label: 'Équipe', skillIds: [], minimumBySlot: { DAY: 1 } }], cycle: { anchorDate: date, days: ['DAY'] } };
  const service = (id: string, userId: string, startMinute: number, endMinute: number, serviceDate = date, endDayOffset = 0): PlanningShift => ({
    ...shifts[0], id, userId, date: serviceDate, slotCode: 'DAY', startMinute, endMinute, endDayOffset, breakMinutes: 0,
    startsAt: civilTimeToInstant(serviceDate, startMinute, 'Europe/Paris'), endsAt: civilTimeToInstant(addDays(serviceDate, endDayOffset), endMinute, 'Europe/Paris'),
  });
  const simulate = (services: PlanningShift[], minimum = 1, people?: PlanningMember[], config = daySettings, start = date, end = date) => simulateTeamPlanning({
    teamId: 'team', start, end, settings: { ...config, positions: [{ ...config.positions[0], minimumBySlot: { DAY: minimum } }] },
    coverageDates: new Set([start]), shifts: services,
    members: people ?? [...new Set(services.map((shift) => shift.userId))].map((id) => ({ ...member, id })),
  });

  it('couvre la journée avec deux personnes qui se relaient exactement à midi', () => {
    const result = simulate([service('morning', 'a', 540, 720), service('afternoon', 'b', 720, 1020)]);
    expect(result.coverage[0]).toMatchObject({ available: 1, tentative: 0, assigned: 2, below: false });
    expect(result.canPublish).toBe(true);
  });
  it('bloque un vrai trou d’une minute entre deux relais', () => {
    const result = simulate([service('morning', 'a', 540, 720), service('afternoon', 'b', 721, 1020)]);
    expect(result.coverage[0]).toMatchObject({ available: 0, tentative: 0, confirmedBelow: true });
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'coverage_confirmed', level: 'block' }));
    expect(result.canPublish).toBe(false);
  });
  it('contrôle le minimum de deux personnes sur chaque portion, après chaque départ', () => {
    const services = [service('all-day', 'a', 540, 1020), service('morning', 'b', 540, 720), service('afternoon', 'c', 720, 1020)];
    const covered = simulate(services, 2);
    expect(covered.coverage[0]).toMatchObject({ available: 2, below: false });
    expect(covered.canPublish).toBe(true);
    const missingRelay = simulate(services.slice(0, 2), 2);
    expect(missingRelay.coverage[0]).toMatchObject({ available: 1, confirmedBelow: true });
    expect(missingRelay.canPublish).toBe(false);
  });
  it('plusieurs services successifs d’une même personne ne créent pas un deuxième salarié', () => {
    const services = [service('morning', 'a', 540, 720), service('afternoon', 'a', 720, 1020)];
    expect(simulate(services).coverage[0]).toMatchObject({ available: 1, below: false });
    const twoRequired = simulate(services, 2);
    expect(twoRequired.coverage[0]).toMatchObject({ available: 1, confirmedBelow: true });
    expect(twoRequired.canPublish).toBe(false);
  });
  it('un doublon chevauchant reste invalide et ne gonfle pas les effectifs', () => {
    const result = simulate([service('first', 'a', 540, 840), service('duplicate', 'a', 720, 1020), service('valid', 'b', 540, 1020)], 2);
    expect(result.coverage[0]).toMatchObject({ available: 1, confirmedBelow: true });
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'overlap', level: 'block' }));
    expect(result.canPublish).toBe(false);
  });
  it('calcule séparément la couverture certaine et celle sous réserve sur chaque portion', () => {
    const people = [{ ...member, id: 'a' }, { ...member, id: 'b', requests: [{ startDate: date, endDate: date, startPart: 'AFTERNOON' as const, endPart: 'AFTERNOON' as const, status: 'PENDING' }] }];
    const result = simulate([service('morning', 'a', 540, 720), service('afternoon', 'b', 720, 1020)], 1, people);
    expect(result.coverage[0]).toMatchObject({ available: 0, tentative: 1, confirmedBelow: false, below: true });
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'coverage_pending', level: 'warn' }));
    expect(result.canPublish).toBe(true);
  });
  it('borne le calcul à l’amplitude requise, sans créer de manque avant ou après', () => {
    const result = simulate([service('morning', 'a', 480, 720), service('afternoon', 'b', 720, 1080)]);
    expect(result.coverage[0]).toMatchObject({ available: 1, below: false });
    expect(result.canPublish).toBe(true);
  });
  it('relie deux dates de service pendant une nuit qui traverse le changement d’heure', () => {
    const nightDate = '2030-03-30';
    const nightSettings: TeamPlanningSettings = { ...daySettings, slots: [{ ...daySettings.slots[0], startMinute: 1320, endMinute: 360, endDayOffset: 1 }] };
    const result = simulate([service('evening', 'a', 1320, 0, nightDate, 1), service('night', 'b', 0, 360, addDays(nightDate, 1))], 1, undefined, nightSettings, nightDate, addDays(nightDate, 1));
    expect(result.coverage[0]).toMatchObject({ date: nightDate, available: 1, tentative: 0, assigned: 2, below: false });
    expect(result.totalMinutes).toBe(420);
    expect(result.canPublish).toBe(true);
  });
});

describe('remplaçants du brouillon, contexte sans motifs privés', () => {
  const candidate: PlanningMember & { name: string } = { ...member, id: 'candidate', name: 'Candidat Test' };
  const suggest = (person = candidate, neighbouringShifts = [] as typeof shifts) => suggestDraftShiftReplacements({ teamId: 'team', start: date, end: date, shift: shifts[0], shifts, members: [person], revisions, neighbouringShifts });
  it('ne compte pas le service remplacé comme conflit et respecte le déjeuner bureau', () => {
    const other = { ...shifts[1], id: 'candidate-pm', userId: candidate.id };
    const result = suggestDraftShiftReplacements({ teamId: 'team', start: date, end: date, shift: shifts[0], shifts: [...shifts, other], members: [candidate], revisions, neighbouringShifts: [] });
    expect(result[0]).toMatchObject({ eligible: true, issues: [], plannedMinutes: 420 });
  });
  it('écarte un rattachement fini, une compétence manquante et un chevauchement publié', () => {
    expect(suggest({ ...candidate, primaryTeamId: null, memberships: [{ teamId: 'team', startDate: '2030-04-01', endDate: '2030-04-07' }] })[0]).toMatchObject({ eligible: false, issues: [{ code: 'outside_membership' }] });
    const required = { ...shifts[0], requiredSkillIds: ['skill'] };
    expect(suggestDraftShiftReplacements({ teamId: 'team', start: date, end: date, shift: required, shifts, members: [candidate], revisions, neighbouringShifts: [] })[0].issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'missing_skill' })]));
    expect(suggest(candidate, [{ ...shifts[0], id: 'other-team', teamId: 'other', userId: candidate.id }])[0].eligible).toBe(false);
  });
  it('signale férié et temps partiel, laisse une réserve distincte pour congé en attente', () => {
    expect(suggest({ ...candidate, holidays: new Set([date]) })[0].issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'holiday' })]));
    expect(suggest({ ...candidate, schedule: [{ weekday: 1, working: true, morningWorking: false, afternoonWorking: true }] })[0].issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'not_scheduled' })]));
    expect(suggest({ ...candidate, requests: [{ startDate: date, endDate: date, startPart: 'MORNING', endPart: 'MORNING', status: 'PENDING' }] })[0]).toMatchObject({ eligible: true, issues: [{ code: 'pending_absence', level: 'warn' }] });
  });
});

// Constat G5 : alertes créées par l'affectation seulement, tri sur la charge
// rapportée à la capacité, sur plusieurs jours.
describe('remplaçants du brouillon sur une semaine', () => {
  const end = addDays(date, 4);
  const week = generateTeamPlanning({ teamId: 'team', start: date, end, settings, members: [member], assignments: [] });
  const target = week.find((shift) => shift.date === date && shift.slotCode === 'AM')!;
  const give = (userId: string, day: string, slotCode: string) => ({ ...week.find((shift) => shift.date === day && shift.slotCode === slotCode)!, id: `${userId}-${day}-${slotCode}`, userId });
  it('n’écarte pas un candidat pour un congé confirmé posé sur un autre de ses services', () => {
    const bruno = { ...member, id: 'bruno', name: 'Bruno', requests: [{ startDate: addDays(date, 2), endDate: addDays(date, 2), startPart: 'MORNING' as const, endPart: 'AFTERNOON' as const, status: 'APPROVED' }] };
    const result = suggestDraftShiftReplacements({ teamId: 'team', start: date, end, shift: target, shifts: [...week, give('bruno', addDays(date, 2), 'AM')], members: [bruno], revisions, neighbouringShifts: [] });
    expect(result[0]).toMatchObject({ userId: 'bruno', eligible: true, issues: [] });
  });
  it('classe d’abord la charge la plus faible rapportée à la capacité', () => {
    const partTime = { ...member, id: 'partiel', name: 'Anaïs', schedule: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, working: weekday <= 2, morningWorking: weekday <= 2, afternoonWorking: false })) };
    const fullTime = { ...member, id: 'plein', name: 'Zoé' };
    const shifts = [...week, give('partiel', addDays(date, 1), 'AM'), give('plein', addDays(date, 1), 'AM'), give('plein', addDays(date, 1), 'PM'), give('plein', addDays(date, 2), 'AM')];
    const result = suggestDraftShiftReplacements({ teamId: 'team', start: date, end, shift: target, shifts, members: [partTime, fullTime], revisions, neighbouringShifts: [] });
    expect(result.map((row) => row.userId)).toEqual(['plein', 'partiel']);
    expect(result[1].plannedMinutes! < result[0].plannedMinutes!).toBe(true);
    expect(result[1].loadRatio).toBe(1);
  });
});

describe('tableau de brouillon accessible', () => {
  it('conserve un même identifiant et les exceptions horaires dans un déplacement', () => {
    const result = draftMoveInput({ ...serial[0], startMinute: 555, breakMinutes: 15 }, 'replacement', '2030-04-09');
    expect(result).toEqual({ shiftId: serial[0].id, userId: 'replacement', date: '2030-04-09', slotCode: 'AM', positionCode: 'GENERAL', timing: { startMinute: 555, endMinute: 720, endDayOffset: 0, breakMinutes: 15 } });
    expect(result).not.toHaveProperty('remove');
  });
  it('garde les personnes sans service et les anciens membres encore affectés', () => {
    const rows = draftBoardPeople([{ id: 'free', name: 'Personne sans service' }], serial);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === 'owner')!.byDate.get(date)).toHaveLength(2);
    expect(rows.find((row) => row.id === 'free')!.byDate.size).toBe(0);
  });
  it('expose les services au clavier, les dates de dépôt et les actions d’ajout', () => {
    const html = renderToStaticMarkup(createElement(DraftBoard, { draft: { id: 'draft', name: null, status: 'DRAFT', todayAdjustment: false, version: 1, configVersion: 1, source: 'cycles', startDate: date, endDate: date, revisions, shifts: serial }, members: [{ id: 'owner', name: 'Élodie Test' }], pending: false, error: null, onChange: vi.fn() }));
    expect(html).toContain('aria-label="Planning visuel du brouillon"');
    expect(html).toContain('Modifier le service de Élodie Test');
    expect(html).toContain('draggable="true"');
    expect(html).toContain('data-draft-cell="owner:2030-04-08"');
    expect(html).toContain('Ajouter un service pour Élodie Test');
  });
});
