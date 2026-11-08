import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findSession: vi.fn(),
  revokeSessions: vi.fn().mockResolvedValue({ count: 1 }),
}));

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    get: () => ({ value: 'session-token' }),
    set: vi.fn(),
    delete: vi.fn(),
  })),
  headers: vi.fn(async () => new Headers()),
}));

vi.mock('next/server', () => ({
  after: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw new Error(`NEXT_REDIRECT:${url}`); }),
}));

vi.mock('@/server/db', () => ({
  db: {
    session: {
      findUnique: mocks.findSession,
      delete: vi.fn(),
      deleteMany: mocks.revokeSessions,
    },
  },
}));

import { requirePageUser, requirePasswordChangeUser, requireUser } from '@/server/auth';

describe('gardes des mutations et API authentifiées', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findSession.mockResolvedValue({
      id: 'session-1',
      userId: 'user-1',
      expiresAt: new Date('2099-01-01T00:00:00.000Z'),
      user: {
        id: 'user-1',
        organizationId: 'org-1',
        status: 'ACTIVE',
        isSuperAdmin: false,
        mustChangePassword: false,
      },
    });
  });

  it('rend l’utilisateur actif aux services', async () => {
    await expect(requireUser()).resolves.toMatchObject({
      id: 'user-1',
      organizationId: 'org-1',
    });
  });
  it('révoque les sessions d’un compte supprimé, même encore actif', async () => {
    mocks.findSession.mockResolvedValue({ id: 's', userId: 'user-1', expiresAt: new Date('2099-01-01'),
      user: { id: 'user-1', status: 'ACTIVE', deletedAt: new Date() } });
    await expect(requireUser()).rejects.toMatchObject({ status: 401 });
    expect(mocks.revokeSessions).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
  });

  it('bloque toutes les actions/API tant que le mot de passe provisoire subsiste', async () => {
    mocks.findSession.mockResolvedValue({
      id: 'session-1',
      userId: 'user-1',
      expiresAt: new Date('2099-01-01T00:00:00.000Z'),
      user: {
        id: 'user-1',
        organizationId: 'org-1',
        status: 'ACTIVE',
        isSuperAdmin: false,
        mustChangePassword: true,
      },
    });
    await expect(requireUser()).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/mot de passe/),
    });
  });

  it('réserve une garde authentifiée au renouvellement du mot de passe', async () => {
    mocks.findSession.mockResolvedValue({
      id: 'session-1',
      userId: 'user-1',
      expiresAt: new Date('2099-01-01T00:00:00.000Z'),
      user: {
        id: 'user-1',
        organizationId: 'org-1',
        status: 'ACTIVE',
        isSuperAdmin: false,
        mustChangePassword: true,
      },
    });

    await expect(requirePasswordChangeUser()).resolves.toMatchObject({ id: 'user-1' });
  });

  // Constat S2 : une page ne se rend jamais pour un mot de passe provisoire ;
  // la redirection précède toute lecture de données métier.
  it('redirige les pages vers le choix du mot de passe tant que le provisoire subsiste', async () => {
    mocks.findSession.mockResolvedValue({
      id: 'session-1', userId: 'user-1', expiresAt: new Date('2099-01-01T00:00:00.000Z'),
      user: { id: 'user-1', organizationId: 'org-1', status: 'ACTIVE', isSuperAdmin: false, mustChangePassword: true },
    });
    await expect(requirePageUser()).rejects.toThrow('NEXT_REDIRECT:/mot-de-passe-provisoire');
  });
});
