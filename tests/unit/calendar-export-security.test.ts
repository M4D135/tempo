vi.mock('@/server/services/feature-configuration', async () => (await import('../helpers/feature-configuration')).availableFeatureMocks());
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  getEffectivePermissions: vi.fn(),
  findRequests: vi.fn(),
  listTeamEvents: vi.fn(),
  listActiveTeamIds: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@/server/auth', () => ({
  requireUser: mocks.requireUser,
  AuthError: class AuthError extends Error {
    status = 401;
  },
}));

vi.mock('@/server/acl/engine', () => ({
  getEffectivePermissions: mocks.getEffectivePermissions,
}));

vi.mock('@/server/db', () => ({
  db: {
    leaveRequest: {
      findMany: mocks.findRequests,
    },
  },
}));

vi.mock('@/server/services/team-events', () => ({
  listVisibleTeamEventOccurrencesForScope: mocks.listTeamEvents,
}));

vi.mock('@/server/services/team-scope', () => ({
  listActiveTeamIdsForUserPeriod: mocks.listActiveTeamIds,
}));

vi.mock('@/server/services/audit', () => ({
  audit: mocks.audit,
}));

import { GET } from '@/app/api/v1/exports/calendrier/route';

describe('confidentialité de l’export calendrier authentifié', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({
      id: 'user-1',
      organizationId: 'org-1',
      primaryTeamId: 'team-a',
      timezone: 'Europe/Paris',
    });
    mocks.getEffectivePermissions.mockResolvedValue(
      new Set(['calendar.view.all']),
    );
    mocks.listTeamEvents.mockResolvedValue([]);
    mocks.audit.mockResolvedValue(undefined);
  });

  it('masque les types sensibles et ne charge aucun motif privé en scope FULL', async () => {
    mocks.findRequests.mockResolvedValue([{
      id: 'leave-1',
      startDate: '2026-08-10',
      endDate: '2026-08-10',
      startPart: 'FULL',
      endPart: 'FULL',
      privateReason: 'Diagnostic confidentiel',
      publicComment: 'Commentaire interne',
      handoverNote: 'Note de relais',
      user: { firstName: 'Zoé', lastName: 'Martin' },
      leaveType: {
        label: 'Arrêt maladie',
        privacyLevel: 'SENSITIVE',
      },
    }]);

    const response = await GET(
      new Request('https://tempo.test/api/v1/exports/calendrier'),
      { params: Promise.resolve({}) },
    );
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain('Zoé Martin — Absent');
    expect(body).not.toContain('Arrêt maladie');
    expect(body).not.toContain('Diagnostic confidentiel');
    expect(body).not.toContain('Commentaire interne');
    expect(body).not.toContain('Note de relais');
    expect(mocks.listActiveTeamIds).not.toHaveBeenCalled();
    expect(mocks.findRequests).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        organizationId: 'org-1',
        user: expect.objectContaining({
          organizationId: 'org-1',
          status: 'ACTIVE',
        }),
      }),
      select: expect.not.objectContaining({
        privateReason: expect.anything(),
        publicComment: expect.anything(),
        handoverNote: expect.anything(),
      }),
    }));
  });
});
