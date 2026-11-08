import { describe, expect, it } from 'vitest';
import { defaultSchedule } from '@/server/domain/duration';
import { computePilotageSkillWindow, type PilotageSkill, type PilotageSkillMember } from '@/server/domain/pilotage-skills';

const MONDAY = '2026-09-07';
const skill: PilotageSkill = { id: 'critical', name: 'Astreinte', criticality: 3, active: true, mode: 'WARN', minimumAvailable: 1 };
function member(id: string, overrides: Partial<PilotageSkillMember> = {}): PilotageSkillMember {
  return { id, primaryTeamId: 'team-a', memberships: [], schedule: defaultSchedule(), requests: [], holidays: new Set(), skills: [skill], ...overrides };
}
function absence(status = 'APPROVED', date = MONDAY) {
  return { status, startDate: date, endDate: date, startPart: 'FULL' as const, endPart: 'FULL' as const };
}
function calculate(members: PilotageSkillMember[], overrides: Partial<Parameters<typeof computePilotageSkillWindow>[0]> = {}) {
  return computePilotageSkillWindow({ teamIds: ['team-a'], members, start: MONDAY, end: MONDAY, ...overrides });
}

describe('veille des compétences du pilotage', () => {
  it('détecte la rupture de qualification à la date effective, même avec un détenteur présent', () => {
    const holder = member('qualified', { skills: [{ ...skill, validity: [{ startsOn: null, endsOn: MONDAY }] }] });
    expect(calculate([holder], { end: '2026-09-08' }).slots.map((slot) => [slot.date, slot.available])).toEqual([['2026-09-08', 0], ['2026-09-08', 0]]);
  });
  it('détecte le dernier détenteur absent, sans compter un collègue non qualifié', () => {
    expect(calculate([member('holder', { requests: [absence()] }), member('other', { skills: [] })]).slots).toEqual([
      { skillId: skill.id, skillName: skill.name, date: MONDAY, half: 'MORNING', teamIds: ['team-a'], required: 1, available: 0, tentative: 0, confirmedBelow: true },
      { skillId: skill.id, skillName: skill.name, date: MONDAY, half: 'AFTERNOON', teamIds: ['team-a'], required: 1, available: 0, tentative: 0, confirmedBelow: true },
    ]);
  });

  it('sépare les demandes en attente du déficit déjà confirmé', () => {
    const pending = member('pending', { requests: [absence('PENDING')] });
    expect(calculate([pending]).slots).toHaveLength(2);
    expect(calculate([pending]).slots[0]).toMatchObject({ available: 0, tentative: 1, confirmedBelow: false });
    const minimumTwo = { ...skill, minimumAvailable: 2 };
    expect(calculate([member('pending', { skills: [minimumTwo], requests: [absence('PENDING')] })]).slots[0])
      .toMatchObject({ required: 2, available: 0, tentative: 1, confirmedBelow: true });
    expect(calculate([pending, member('available')]).slots).toEqual([]);
  });

  it.each(['CANCELLATION_PENDING', 'SHORTEN_PENDING'])('garde l’absence pré-validée pendant %s', (status) => {
    expect(calculate([member('holder', { requests: [absence(status)] })]).slots[0])
      .toMatchObject({ available: 0, tentative: 0, confirmedBelow: true });
  });

  it.each(['DRAFT', 'CANCELLED', 'REJECTED'])('ne retire aucune compétence pour une demande %s', (status) => {
    expect(calculate([member('holder', { requests: [absence(status)] })]).slots).toEqual([]);
  });

  it('respecte le matin, l’après-midi et les bornes des absences sur plusieurs jours', () => {
    const request = { ...absence(), endDate: '2026-09-08', startPart: 'AFTERNOON' as const, endPart: 'MORNING' as const };
    expect(calculate([member('holder', { requests: [request] })], { end: '2026-09-08' }).slots.map((slot) => [slot.date, slot.half]))
      .toEqual([[MONDAY, 'AFTERNOON'], ['2026-09-08', 'MORNING']]);
  });

  it('dédoublonne une personne multi-équipe et applique le minimum une seule fois sur l’union', () => {
    const holder = member('same', { skills: [skill, skill], memberships: [{ teamId: 'team-b', startDate: null, endDate: null }] });
    expect(calculate([holder, holder], { teamIds: ['team-a', 'team-b'] })).toMatchObject({ evaluatedSkills: 1, evaluatedHalves: 2, slots: [] });
    const needsTwo = { ...holder, skills: [{ ...skill, minimumAvailable: 2 }] };
    expect(calculate([needsTwo, needsTwo], { teamIds: ['team-a', 'team-b'] }).slots[0])
      .toMatchObject({ available: 1, required: 2, teamIds: ['team-a', 'team-b'] });
    expect(calculate([holder, member('second', { primaryTeamId: 'team-b' })], { teamIds: ['team-a', 'team-b'] }).slots).toEqual([]);
  });

  it('n’utilise jamais un détenteur extérieur pour masquer un déficit local', () => {
    const inside = member('inside', { requests: [absence()] });
    const outside = member('outside', { primaryTeamId: 'not-visible' });
    expect(calculate([inside, outside]).slots[0]).toMatchObject({ available: 0, teamIds: ['team-a'], confirmedBelow: true });
    expect(calculate([outside])).toEqual({ evaluatedSkills: 0, evaluatedHalves: 0, slots: [] });
  });

  it('applique les rattachements secondaires datés avec des bornes inclusives', () => {
    const temporary = member('temporary', { primaryTeamId: 'outside',
      memberships: [{ teamId: 'team-a', startDate: '2026-09-08', endDate: '2026-09-09' }] });
    const inside = member('inside', { requests: [{ ...absence(), endDate: '2026-09-10' }] });
    expect(calculate([inside, temporary], { end: '2026-09-10' }).slots.map((slot) => slot.date))
      .toEqual([MONDAY, MONDAY, '2026-09-10', '2026-09-10']);
    const newSkillHolder = { ...temporary, requests: [{ ...absence(), endDate: '2026-09-10' }] };
    expect(calculate([newSkillHolder, member('other', { skills: [] })], { end: '2026-09-10' }).slots.map((slot) => slot.date))
      .toEqual(['2026-09-08', '2026-09-08', '2026-09-09', '2026-09-09']);
  });

  it('respecte les temps partiels et fériés sans alerter sur une fermeture collective', () => {
    const morningsOnly = defaultSchedule().map((day) => ({ ...day, afternoonWorking: false }));
    const holder = member('holder', { schedule: morningsOnly });
    const colleague = member('colleague', { skills: [] });
    expect(calculate([holder, colleague]).slots.map((slot) => slot.half)).toEqual(['AFTERNOON']);
    expect(calculate([holder]).slots).toEqual([]);
    const holidayHolder = member('holder', { holidays: new Set([MONDAY]) });
    expect(calculate([holidayHolder, colleague]).slots).toHaveLength(2);
    expect(calculate([holidayHolder, { ...colleague, holidays: new Set([MONDAY]) }])).toMatchObject({ evaluatedSkills: 1, evaluatedHalves: 0, slots: [] });
    expect(calculate([holder], { start: '2026-09-12', end: '2026-09-13' })).toMatchObject({ evaluatedHalves: 0, slots: [] });
  });

  it.each([{ criticality: 1 }, { criticality: 2 }, { active: false }, { mode: 'OFF' as const }, { minimumAvailable: 0 }])('ignore les règles non critiques ou inactives : %j', (change) => {
    expect(calculate([member('holder', { skills: [{ ...skill, ...change }], requests: [absence()] })]))
      .toEqual({ evaluatedSkills: 0, evaluatedHalves: 0, slots: [] });
  });

  it('évalue aussi les règles BLOCK sans créer une décision ou modifier ses entrées', () => {
    const holder = member('holder', { skills: [{ ...skill, mode: 'BLOCK' }], requests: [absence('PENDING'), absence()] });
    const before = structuredClone(holder);
    const result = calculate([holder]);
    expect(result.slots[0]).toMatchObject({ available: 0, tentative: 0, confirmedBelow: true });
    expect(holder).toEqual(before);
    expect(JSON.stringify(result)).not.toContain('holder');
    expect(JSON.stringify(result)).not.toContain('APPROVED');
  });

  it('couvre les 14 jours, trie par date/demi-journée/compétence et exclut les absences ultérieures', () => {
    const another = { ...skill, id: 'b', name: 'Bureautique' };
    const holder = member('holder', { skills: [another, skill], requests: [absence('PENDING', '2026-09-09'), absence('APPROVED', '2026-09-21')] });
    expect(calculate([holder], { end: '2026-09-20' }).slots.map((slot) => [slot.date, slot.half, slot.skillId])).toEqual([
      ['2026-09-09', 'MORNING', skill.id], ['2026-09-09', 'MORNING', another.id],
      ['2026-09-09', 'AFTERNOON', skill.id], ['2026-09-09', 'AFTERNOON', another.id],
    ]);
    expect(calculate([], { teamIds: [] })).toEqual({ evaluatedSkills: 0, evaluatedHalves: 0, slots: [] });
  });
});
