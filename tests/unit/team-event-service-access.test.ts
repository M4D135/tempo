import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  permissions: vi.fn(),
  actor: vi.fn(),
  events: vi.fn(),
}));

vi.mock('@/server/acl/engine', () => ({
  getFreshEffectivePermissions: mocks.permissions,
}));
vi.mock('@/server/db', () => ({
  db: {
    user: { findFirst: mocks.actor },
    teamEvent: { findMany: mocks.events },
  },
}));
vi.mock('@/server/services/audit', () => ({ audit: vi.fn() }));

import { listManagedTeamEvents } from '@/server/services/team-events';

const actor = {
  id: 'user-1',
  organizationId: 'org-1',
  primaryTeamId: 'team-primary',
};

describe('périmètre de gestion des événements d’équipe', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actor.mockResolvedValue({ id: actor.id });
    mocks.events.mockResolvedValue([]);
  });

  it('la permission globale conserve la barrière tenant mais ignore le périmètre manager', async () => {
    mocks.permissions.mockResolvedValue(new Set([
      'calendar.event.manage.all',
    ]));

    await listManagedTeamEvents(actor, {
      start: '2026-01-01',
      end: '2026-12-31',
    });

    const where = mocks.events.mock.calls[0]?.[0]?.where;
    expect(where.organizationId).toBe('org-1');
    expect(where.team).toEqual({ active: true });
  });

  it('la permission manager reste bornée aux activités gérées ou déléguées', async () => {
    mocks.permissions.mockResolvedValue(new Set([
      'calendar.event.manage.team',
    ]));

    await listManagedTeamEvents(actor, {
      start: '2026-01-01',
      end: '2026-12-31',
    });

    const where = mocks.events.mock.calls[0]?.[0]?.where;
    expect(where.organizationId).toBe('org-1');
    expect(where.team.OR).toEqual([
      { managerId: actor.id },
      {
        ruleEditors: {
          some: {
            userId: actor.id,
            role: { in: ['OWNER', 'DEPUTY'] },
          },
        },
      },
    ]);
  });

  it('un profil en lecture seule ne peut pas ouvrir la gestion', async () => {
    mocks.permissions.mockResolvedValue(new Set([
      'calendar.view.all',
      'audit.view',
    ]));

    await expect(listManagedTeamEvents(actor, {
      start: '2026-01-01',
      end: '2026-12-31',
    })).rejects.toMatchObject({ code: 'forbidden' });
    expect(mocks.events).not.toHaveBeenCalled();
  });
});
