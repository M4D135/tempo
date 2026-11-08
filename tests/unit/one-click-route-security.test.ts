import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readOneClickToken: vi.fn(),
  userFindFirst: vi.fn(),
  decideRequest: vi.fn(),
}));

vi.mock('@/server/db', () => ({
  db: { user: { findFirst: mocks.userFindFirst } },
}));
vi.mock('@/server/services/notify-emails', () => ({
  readOneClickToken: mocks.readOneClickToken,
}));
vi.mock('@/server/services/leave-requests', () => ({
  decideRequest: mocks.decideRequest,
}));

import { GET, POST } from '@/app/api/v1/decisions/one-click/route';

const approvalPayload = {
  requestId: 'request-a',
  approverId: 'approver-a',
  version: 4,
  action: 'approve' as const,
};

function requestForGet(url: string): Parameters<typeof GET>[0] {
  return new Request(url) as unknown as Parameters<typeof GET>[0];
}

function requestForPost(token: string): Parameters<typeof POST>[0] {
  return new Request('https://tempo.example.test/api/v1/decisions/one-click', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
  }) as unknown as Parameters<typeof POST>[0];
}

describe('route de décision depuis un email', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readOneClickToken.mockReturnValue(approvalPayload);
    mocks.userFindFirst.mockResolvedValue({ id: 'approver-a', organizationId: 'org-a' });
    mocks.decideRequest.mockResolvedValue(undefined);
  });

  it('un GET valide ne décide rien et affiche seulement la confirmation', async () => {
    const response = await GET(requestForGet(
      'https://tempo.example.test/api/v1/decisions/one-click?token=signed-token',
    ));

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(
      'https://tempo.example.test/decision-email?token=signed-token',
    );
    expect(mocks.userFindFirst).not.toHaveBeenCalled();
    expect(mocks.decideRequest).not.toHaveBeenCalled();
  });

  it('un GET de refus renvoie vers l’interface commentée sans mutation', async () => {
    mocks.readOneClickToken.mockReturnValue({ ...approvalPayload, action: 'reject' });

    const response = await GET(requestForGet(
      'https://tempo.example.test/api/v1/decisions/one-click?token=reject-token',
    ));

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toContain('/login?next=');
    expect(decodeURIComponent(response.headers.get('location') ?? '')).toContain(
      '/validations/request-a?refus=1',
    );
    expect(mocks.userFindFirst).not.toHaveBeenCalled();
    expect(mocks.decideRequest).not.toHaveBeenCalled();
  });

  it('seul le POST explicite peut approuver avec la version signée', async () => {
    const response = await POST(requestForPost('signed-token'));

    expect(mocks.userFindFirst).toHaveBeenCalledWith({
      where: { id: 'approver-a', status: 'ACTIVE', deletedAt: null },
      select: { id: true, organizationId: true },
    });
    expect(mocks.decideRequest).toHaveBeenCalledWith(
      { id: 'approver-a', organizationId: 'org-a' },
      'request-a',
      4,
      'approve',
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toContain('result=approuvee');
    expect(response.headers.get('location')).toContain('request=request-a');
  });

  it('un jeton invalide ne charge aucun compte et ne décide rien, quel que soit le verbe', async () => {
    mocks.readOneClickToken.mockReturnValue(null);

    const getResponse = await GET(requestForGet(
      'https://tempo.example.test/api/v1/decisions/one-click?token=invalid',
    ));
    const postResponse = await POST(requestForPost('invalid'));

    expect(getResponse.headers.get('location')).toContain('result=lien-invalide');
    expect(postResponse.headers.get('location')).toContain('result=lien-invalide');
    expect(mocks.userFindFirst).not.toHaveBeenCalled();
    expect(mocks.decideRequest).not.toHaveBeenCalled();
  });
});
