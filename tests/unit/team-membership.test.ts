import { describe, expect, it } from 'vitest';
import {
  countUniqueTeamMemberIds,
  mergeUniqueTeamMembers,
  normalizeTeamMembershipPeriod,
  teamMembershipOverlaps,
  uniqueTeamIdsForPeriod,
} from '@/server/domain/team-membership';

describe('rattachements multi-équipe', () => {
  it('normalise les bornes optionnelles et refuse une période inversée', () => {
    expect(normalizeTeamMembershipPeriod({ startDate: '', endDate: null })).toEqual({
      startDate: null,
      endDate: null,
    });
    expect(normalizeTeamMembershipPeriod({
      startDate: '2026-02-01',
      endDate: '2026-02-28',
    })).toEqual({
      startDate: '2026-02-01',
      endDate: '2026-02-28',
    });
    expect(() => normalizeTeamMembershipPeriod({
      startDate: '2026-03-01',
      endDate: '2026-02-28',
    })).toThrow('postérieure ou égale');
    expect(() => normalizeTeamMembershipPeriod({
      startDate: '2026-02-30',
    })).toThrow('date de début');
  });

  it('considère les bornes comme inclusives', () => {
    const membership = { startDate: '2026-03-10', endDate: '2026-03-20' };
    expect(teamMembershipOverlaps(membership, {
      start: '2026-03-01',
      end: '2026-03-10',
    })).toBe(true);
    expect(teamMembershipOverlaps(membership, {
      start: '2026-03-20',
      end: '2026-03-31',
    })).toBe(true);
    expect(teamMembershipOverlaps(membership, {
      start: '2026-03-21',
      end: '2026-03-31',
    })).toBe(false);
  });

  it('retient toutes les équipes actives sur la période sans dupliquer la principale', () => {
    expect(uniqueTeamIdsForPeriod({
      primaryTeamId: 'support',
      memberships: [
        { teamId: 'support', startDate: null, endDate: null },
        { teamId: 'cyber', startDate: '2026-01-01', endDate: '2026-12-31' },
        { teamId: 'archive', startDate: null, endDate: '2025-12-31' },
      ],
      period: { start: '2026-08-03', end: '2026-08-07' },
    })).toEqual(['support', 'cyber']);
  });

  it('compte un collaborateur une seule fois même si les sources se recoupent', () => {
    expect(countUniqueTeamMemberIds(
      ['alice', 'bob'],
      ['bob', 'charlie', 'charlie'],
    )).toBe(3);
  });

  it('fusionne les membres principaux et secondaires sans doublon', () => {
    expect(mergeUniqueTeamMembers(
      [{ id: 'alice', source: 'principal' }, { id: 'bob', source: 'principal' }],
      [{ id: 'bob', source: 'secondaire' }, { id: 'charlie', source: 'secondaire' }],
    )).toEqual([
      { id: 'alice', source: 'principal' },
      { id: 'bob', source: 'secondaire' },
      { id: 'charlie', source: 'secondaire' },
    ]);
  });
});
