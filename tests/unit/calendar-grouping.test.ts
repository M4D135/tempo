import { describe, expect, it } from 'vitest';
import { groupCalendarMembers, type CalendarGroupMember } from '@/server/domain/calendar-grouping';

const period = { start: '2026-10-01', end: '2026-12-31' };
const teams = [{ id: 'b', name: 'Support' }, { id: 'a', name: 'Accueil' }];
const member = (id: string, primaryTeamId: string | null, extra: Partial<CalendarGroupMember> = {}): CalendarGroupMember =>
  ({ id, name: id, primaryTeamId, memberships: [], ...extra });

describe('regroupement du calendrier global', () => {
  it('garde une seule ligne pour une personne rattachée à plusieurs équipes', () => {
    const person = member('Zoé', 'b', { memberships: [{ teamId: 'a', startDate: null, endDate: null }] });
    const groups = groupCalendarMembers([person, person, member('Éric', 'a')], teams, period);
    expect(groups.map((group) => [group.name, group.members.map((row) => row.id)])).toEqual([
      ['Accueil', ['Éric']],
      ['Support', ['Zoé']],
    ]);
  });

  it('retient uniquement une équipe visible et un rattachement actif sur la période', () => {
    const person = member('Alice', 'equipe-etrangere', { memberships: [
      { teamId: 'a', startDate: null, endDate: '2026-09-30' },
      { teamId: 'b', startDate: '2026-12-31', endDate: null },
    ] });
    expect(groupCalendarMembers([person], teams, period)[0]?.id).toBe('b');
    expect(groupCalendarMembers([person], [teams[1]!], period)[0]?.id).toBe('sans-equipe-principale');
  });

  it('ne perd pas les personnes sans équipe principale et ne crée pas de groupes vides', () => {
    const groups = groupCalendarMembers([member('Sans équipe', null)], teams, period);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.members[0]?.id).toBe('Sans équipe');
    expect(groupCalendarMembers([], teams, period)).toEqual([]);
  });
});
