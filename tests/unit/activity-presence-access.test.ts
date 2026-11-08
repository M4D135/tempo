import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadCalendarTeamAccess: vi.fn(),
  teamFindMany: vi.fn(),
  published: vi.fn(),
}));

vi.mock('@/server/services/published-presence', () => ({ loadPublishedPresence: mocks.published }));

vi.mock('@/server/services/calendar-page-access', () => ({
  loadCalendarTeamAccess: mocks.loadCalendarTeamAccess,
}));

vi.mock('@/server/db', () => ({
  db: {
    team: {
      findMany: mocks.teamFindMany,
    },
  },
}));

import { listActivityPresence } from '@/server/services/activity-presence';

const actor = {
  id: 'user-1',
  organizationId: 'org-1',
  primaryTeamId: 'team-a',
};

describe('périmètre du tableau de présence de l’accueil', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.teamFindMany.mockResolvedValue([]);
    mocks.published.mockResolvedValue({ windows: [], shifts: [] });
  });

  it('recalcule les équipes autorisées côté serveur et conserve le tenant', async () => {
    mocks.loadCalendarTeamAccess.mockResolvedValue({
      access: 'TEAM',
      teams: [{ id: 'team-a' }],
    });

    await expect(listActivityPresence(actor, '2026-08-10')).resolves.toEqual([]);

    expect(mocks.loadCalendarTeamAccess).toHaveBeenCalledWith(actor, {
      start: '2026-08-10',
      end: '2026-08-10',
    });
    expect(mocks.teamFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: { in: ['team-a'] },
        organizationId: 'org-1',
        active: true,
      },
    }));
    expect(mocks.published).toHaveBeenCalledWith('org-1', ['team-a'], { start: '2026-08-10', end: '2026-08-10' });
  });

  it('ne charge aucune présence sans permission calendrier', async () => {
    mocks.loadCalendarTeamAccess.mockResolvedValue({
      access: 'NONE',
      teams: [],
    });

    await expect(listActivityPresence(actor, '2026-08-10')).resolves.toEqual([]);
    expect(mocks.teamFindMany).not.toHaveBeenCalled();
    expect(mocks.published).not.toHaveBeenCalled();
  });
});
