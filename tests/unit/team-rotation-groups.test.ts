import { describe, expect, it } from 'vitest';
import { defaultTeamPlanningSettings, generateTeamPlanning } from '@/server/domain/team-planning';
import { normalizeRotationApplication, normalizeRotationGroup, rotationApplicationOffset, rotationMembershipCovers, rotationOffsetForFirstDay } from '@/server/domain/team-rotation-groups';

const start = '2030-01-10';
const settings = { ...defaultTeamPlanningSettings('2030-01-07'), mode: 'CYCLE' as const, respectHolidays: false,
  cycle: { anchorDate: '2030-01-07', days: ['AM', 'PM', null] } };
const revision = { version: 1, effectiveFrom: '2030-01-01', settings };
const application = { groupId: 'g', expectedVersion: 1, configVersion: 1, startDate: start, endDate: '2030-01-12', firstCycleDay: 2, positionCode: 'GENERAL' };

describe('groupes de rotation : règles pures', () => {
  it('prépare un groupe vide, normalise son nom et dédouble ses membres', () => {
    expect(normalizeRotationGroup({ name: ' Groupe A ', userIds: ['z', 'a', 'a'] })).toMatchObject({ name: 'Groupe A', normalizedName: 'groupe a', userIds: ['a', 'z'], active: true });
    expect(normalizeRotationGroup({ name: 'B', userIds: [] }).userIds).toEqual([]);
  });
  it.each([{ name: '', userIds: [] }, { name: 'a'.repeat(61), userIds: [] }, { name: 'A', userIds: Array.from({ length: 501 }, (_, i) => String(i)) }, { id: 'g', name: 'A', userIds: [] }])('refuse une composition invalide ou une édition sans version', (input) => {
    expect(() => normalizeRotationGroup(input)).toThrow();
  });
  it('convertit le premier jour choisi comme le moteur réel, y compris avant l’ancre', () => {
    for (const date of ['2030-01-02', start]) for (const firstCycleDay of [1, 2, 3]) {
      const offset = rotationOffsetForFirstDay(settings.cycle.anchorDate, date, firstCycleDay, 3);
      const rows = generateTeamPlanning({ teamId: 't', start: date, end: date, settings,
        members: [{ id: 'p', primaryTeamId: 't', memberships: [], schedule: null, holidays: new Set(), requests: [], skillIds: [] }],
        assignments: [{ userId: 'p', startDate: date, endDate: date, positionCode: 'GENERAL', offset }] });
      expect(rows.map((row) => row.slotCode)).toEqual(firstCycleDay === 3 ? [] : [firstCycleDay === 1 ? 'AM' : 'PM']);
    }
  });
  it('refuse les dates inversées, les journées commencées et un premier jour absent du cycle', () => {
    expect(() => normalizeRotationApplication({ ...application, endDate: '2030-01-09' })).toThrow();
    expect(() => rotationApplicationOffset(application, [revision], start)).toThrow('demain');
    expect(() => rotationApplicationOffset({ ...application, firstCycleDay: 4 }, [revision], '2030-01-09')).toThrow('jour existant');
  });
  it('contrôle le mode et le poste dans les révisions de la période, y compris sans fin', () => {
    expect(rotationApplicationOffset(application, [revision], '2030-01-09')).toBe(1);
    const office = { version: 2, effectiveFrom: '2030-01-15', settings: { ...settings, mode: 'OFFICE' as const } };
    expect(() => rotationApplicationOffset({ ...application, endDate: null }, [revision, office], '2030-01-09')).toThrow('entièrement');
    const removedPost = { ...office, effectiveFrom: '2030-01-11', settings: { ...settings, positions: [{ ...settings.positions[0], code: 'OTHER' }] } };
    expect(() => rotationApplicationOffset(application, [revision, removedPost], '2030-01-09')).toThrow('poste');
    expect(rotationApplicationOffset(application, [revision, office], '2030-01-09')).toBe(1);
    // Une révision remplacée à la même date ne fait plus autorité.
    expect(rotationApplicationOffset({ ...application, endDate: null }, [revision, office, { ...office, version: 3, settings }], '2030-01-09')).toBe(1);
  });
  it('exige la couverture de toute la période et accepte des rattachements contigus', () => {
    const person = { primaryTeamId: null, memberships: [{ teamId: 't', startDate: '2030-01-10', endDate: '2030-01-11' }, { teamId: 't', startDate: '2030-01-12', endDate: '2030-01-20' }] };
    expect(rotationMembershipCovers(person, 't', start, '2030-01-20')).toBe(true);
    expect(rotationMembershipCovers(person, 't', start, '2030-01-21')).toBe(false);
    expect(rotationMembershipCovers(person, 'other', start, '2030-01-20')).toBe(false);
    expect(rotationMembershipCovers({ ...person, memberships: [person.memberships[0], { ...person.memberships[1], startDate: '2030-01-13' }] }, 't', start, '2030-01-20')).toBe(false);
    expect(rotationMembershipCovers(person, 't', start, null)).toBe(false);
    expect(rotationMembershipCovers({ ...person, memberships: [{ teamId: 't', startDate: '2030-01-10', endDate: null }] }, 't', start, null)).toBe(true);
    expect(rotationMembershipCovers({ primaryTeamId: 't', memberships: [] }, 't', start, null)).toBe(true);
  });
});
