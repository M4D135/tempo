import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  canRevealCalendarAbsenceType,
  calendarPageAccess,
  resolveCalendarTeam,
} from '@/server/domain/calendar-access';

const mocks = vi.hoisted(() => ({
  checkPermission: vi.fn(),
  teamFindMany: vi.fn(),
}));

vi.mock('@/server/acl/engine', () => ({
  checkPermission: mocks.checkPermission,
}));

vi.mock('@/server/db', () => ({
  db: {
    team: {
      findMany: mocks.teamFindMany,
    },
  },
}));

import {
  buildAccessibleCalendarTeamsWhere,
  buildCalendarMembersWhere,
  buildCalendarRequestVisibilityWhere,
  calendarMemberVisiblePeriod,
  loadCalendarTeamAccess,
} from '@/server/services/calendar-page-access';

const period = { start: '2026-08-01', end: '2026-08-31' };
const user = {
  id: 'user-1',
  organizationId: 'org-1',
  primaryTeamId: 'plateforme',
};

describe('résolution ACL du calendrier applicatif', () => {
  it('donne la priorité à calendar.view.all, y compris pour un auditeur', () => {
    expect(calendarPageAccess(true, true)).toBe('ALL');
    expect(calendarPageAccess(true, false)).toBe('ALL');
    expect(calendarPageAccess(false, true)).toBe('TEAM');
    expect(calendarPageAccess(false, false)).toBe('NONE');
  });

  it('ne révèle pas une absence sensible avec la seule visibilité globale', () => {
    expect(canRevealCalendarAbsenceType({
      privacyLevel: 'SENSITIVE',
      isOwnAbsence: false,
      canViewPrivateAbsenceTypes: false,
    })).toBe(false);
    expect(canRevealCalendarAbsenceType({
      privacyLevel: 'MASKED',
      isOwnAbsence: false,
      canViewPrivateAbsenceTypes: false,
    })).toBe(false);
    expect(canRevealCalendarAbsenceType({
      privacyLevel: 'PUBLIC',
      isOwnAbsence: false,
      canViewPrivateAbsenceTypes: false,
    })).toBe(true);
  });

  it('autorise « toutes » uniquement avec calendar.view.all', () => {
    expect(resolveCalendarTeam({
      access: 'ALL',
      allowedTeamIds: ['plateforme', 'support'],
      requestedTeam: 'toutes',
    }).teamId).toBeNull();

    expect(resolveCalendarTeam({
      access: 'TEAM',
      allowedTeamIds: ['plateforme'],
      requestedTeam: 'toutes',
      primaryTeamId: 'plateforme',
    })).toMatchObject({
      teamId: 'plateforme',
      rejectedRequestedTeam: true,
    });
  });

  it('neutralise un id forgé dans l’URL, le profil ou le cookie', () => {
    expect(resolveCalendarTeam({
      access: 'TEAM',
      allowedTeamIds: ['plateforme', 'cyber'],
      requestedTeam: 'support',
      accountTeamId: 'data',
      savedTeam: 'toutes',
      primaryTeamId: 'plateforme',
    })).toMatchObject({
      teamId: 'plateforme',
      rejectedRequestedTeam: true,
      invalidAccountPreference: true,
      invalidSavedPreference: true,
    });
  });

  it('retombe sur soi seul quand calendar.view.team n’a aucune équipe liée', () => {
    expect(resolveCalendarTeam({
      access: 'TEAM',
      allowedTeamIds: [],
      requestedTeam: 'toutes',
    }).teamId).toBeNull();

    expect(buildCalendarMembersWhere({
      user,
      access: 'TEAM',
      teamId: null,
      period,
    })).toMatchObject({
      organizationId: 'org-1',
      status: 'ACTIVE',
      id: 'user-1',
    });
  });
});

describe('requêtes bornées du calendrier applicatif', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.teamFindMany.mockResolvedValue([]);
  });

  it('borne calendar.view.team aux équipes liées, managées ou confiées en continuité', () => {
    const where = buildAccessibleCalendarTeamsWhere(user, 'TEAM', period);

    expect(where).toMatchObject({
      active: true,
      organizationId: 'org-1',
      OR: [
        { id: 'plateforme' },
        { managerId: 'user-1' },
        { ruleEditors: { some: { userId: 'user-1' } } },
        {
          memberships: {
            some: {
              userId: 'user-1',
              AND: [
                { OR: [{ startDate: null }, { startDate: { lte: expect.any(Date) } }] },
                { OR: [{ endDate: null }, { endDate: { gte: expect.any(Date) } }] },
              ],
            },
          },
        },
      ],
    });
  });

  it('ne charge les membres que de l’équipe sélectionnée et de la période', () => {
    const where = buildCalendarMembersWhere({
      user,
      access: 'TEAM',
      teamId: 'cyber',
      period,
    });

    expect(where).toMatchObject({
      organizationId: 'org-1',
      status: 'ACTIVE',
      OR: [
        { primaryTeamId: 'cyber' },
        {
          memberships: {
            some: {
              teamId: 'cyber',
              AND: expect.any(Array),
            },
          },
        },
      ],
    });
  });

  it('borne un membre secondaire à l’intersection exacte de son rattachement', () => {
    const visibility = calendarMemberVisiblePeriod({
      userId: 'user-2',
      primaryTeamId: 'support',
      selectedTeamId: 'cyber',
      period,
      memberships: [{
        teamId: 'cyber',
        startDate: new Date('2026-08-10T00:00:00.000Z'),
        endDate: new Date('2026-08-20T00:00:00.000Z'),
      }],
    });

    expect(visibility).toEqual({
      userId: 'user-2',
      period: { start: '2026-08-10', end: '2026-08-20' },
    });
    expect(buildCalendarRequestVisibilityWhere([visibility!])).toEqual({
      OR: [{
        userId: 'user-2',
        startDate: { lte: '2026-08-20' },
        endDate: { gte: '2026-08-10' },
      }],
    });
  });

  it('garde toute la fenêtre pour un membre principal et exclut une adhésion hors fenêtre', () => {
    expect(calendarMemberVisiblePeriod({
      userId: 'user-2',
      primaryTeamId: 'cyber',
      selectedTeamId: 'cyber',
      period,
      memberships: [],
    })).toEqual({ userId: 'user-2', period });

    expect(calendarMemberVisiblePeriod({
      userId: 'user-3',
      primaryTeamId: 'support',
      selectedTeamId: 'cyber',
      period,
      memberships: [{
        teamId: 'cyber',
        startDate: null,
        endDate: new Date('2026-07-31T00:00:00.000Z'),
      }],
    })).toBeNull();
  });

  it('charge toutes les équipes actives seulement avec calendar.view.all', async () => {
    mocks.checkPermission.mockImplementation(
      async (_userId: string, permission: string) => permission === 'calendar.view.all',
    );

    await expect(loadCalendarTeamAccess(user, period)).resolves.toEqual({
      access: 'ALL',
      teams: [],
    });
    expect(mocks.teamFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        active: true,
        organizationId: 'org-1',
      },
    }));
  });

  it('conserve le filtre tenant même avec la visibilité globale', () => {
    expect(buildCalendarMembersWhere({
      user,
      access: 'ALL',
      teamId: null,
      period,
    })).toMatchObject({
      organizationId: 'org-1',
      status: 'ACTIVE',
      OR: [
        {
          primaryTeam: {
            organizationId: 'org-1',
            active: true,
          },
        },
        {
          memberships: {
            some: {
              team: {
                organizationId: 'org-1',
                active: true,
              },
              AND: expect.any(Array),
            },
          },
        },
      ],
    });
  });

  it('ne consulte aucune équipe quand les deux permissions sont absentes', async () => {
    mocks.checkPermission.mockResolvedValue(false);

    await expect(loadCalendarTeamAccess(user, period)).resolves.toEqual({
      access: 'NONE',
      teams: [],
    });
    expect(mocks.teamFindMany).not.toHaveBeenCalled();
  });
});
