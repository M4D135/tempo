import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveSubscription: vi.fn(),
  findUser: vi.fn(),
  findRequests: vi.fn(),
  listTeamEvents: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@/server/services/calendar-subscription', () => ({
  resolveSubscription: mocks.resolveSubscription,
}));

vi.mock('@/server/db', () => ({
  db: {
    user: { findFirst: mocks.findUser },
    leaveRequest: { findMany: mocks.findRequests },
  },
}));

vi.mock('@/server/services/audit', () => ({
  audit: mocks.audit,
}));

vi.mock('@/server/services/team-events', () => ({
  listVisibleTeamEventOccurrencesForScope: mocks.listTeamEvents,
}));

import { GET } from '@/app/api/v1/calendrier/abonnement/feed/[token]/route';

describe('flux ICS par abonnement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveSubscription.mockResolvedValue({
      userId: 'user-1',
      organizationId: 'org-1',
      scope: 'FULL',
    });
    mocks.findUser.mockResolvedValue({
      id: 'user-1',
      role: 'EMPLOYEE',
      primaryTeamId: 'team-1',
      organizationId: 'org-1',
      timezone: 'Europe/Paris',
    });
    mocks.listTeamEvents.mockResolvedValue([]);
    mocks.audit.mockResolvedValue(undefined);
  });

  it('ne divulgue ni type masqué ni motif privé, même en scope FULL', async () => {
    mocks.findRequests.mockResolvedValue([
      {
        id: 'leave-1',
        startDate: '2026-08-10',
        endDate: '2026-08-10',
        startPart: 'FULL',
        endPart: 'FULL',
        privateReason: 'Diagnostic strictement confidentiel',
        publicComment: 'Commentaire qui ne doit pas partir dans le flux',
        user: { firstName: 'Zoé', lastName: 'Martin' },
        leaveType: {
          label: 'Arrêt maladie',
          privacyLevel: 'SENSITIVE',
        },
      },
    ]);

    const response = await GET(
      new Request('https://tempo.test/api/v1/calendrier/abonnement/feed/secret'),
      { params: Promise.resolve({ token: 'secret' }) },
    );
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store, max-age=0');
    expect(body).toContain('Zoé Martin — Absent');
    expect(body).not.toContain('Arrêt maladie');
    expect(body).not.toContain('Diagnostic strictement confidentiel');
    expect(body).not.toContain('Commentaire qui ne doit pas partir dans le flux');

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
      }),
    }));
  });

  it('renvoie un 404 silencieux si le compte a disparu entre les contrôles', async () => {
    mocks.findUser.mockResolvedValue(null);

    const response = await GET(
      new Request('https://tempo.test/api/v1/calendrier/abonnement/feed/secret'),
      { params: Promise.resolve({ token: 'secret' }) },
    );

    expect(response.status).toBe(404);
    expect(mocks.findRequests).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
