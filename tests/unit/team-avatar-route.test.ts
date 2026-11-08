import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  teamFindFirst: vi.fn(),
  lstat: vi.fn(),
  readFile: vi.fn(),
  uploadsDir: vi.fn(() => '/safe/uploads'),
}));

vi.mock('@/server/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/auth')>();
  return { ...actual, requireUser: mocks.requireUser };
});
vi.mock('@/server/db', () => ({
  db: { team: { findFirst: mocks.teamFindFirst } },
}));
vi.mock('@/server/uploads', () => ({ uploadsDir: mocks.uploadsDir }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, lstat: mocks.lstat, readFile: mocks.readFile };
});

import { AuthError } from '@/server/auth';
import { GET } from '@/app/team-avatars/[teamId]/route';

const request = () => GET(
  new Request('http://tempo.test/team-avatars/team-a'),
  { params: Promise.resolve({ teamId: 'team-a' }) },
);

describe('route privée des avatars équipe', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({
      id: 'viewer',
      organizationId: 'org-a',
    });
    mocks.teamFindFirst.mockResolvedValue({
      avatarValue: 'team-avatars/random.png',
    });
    mocks.lstat.mockResolvedValue({
      isFile: () => true,
      isSymbolicLink: () => false,
    });
    mocks.readFile.mockResolvedValue(Buffer.from([1, 2, 3]));
  });

  it('propage le refus de session avant toute lecture', async () => {
    mocks.requireUser.mockRejectedValue(new AuthError(
      403,
      'Changement du mot de passe requis.',
    ));
    const response = await request();
    expect(response.status).toBe(403);
    expect(mocks.teamFindFirst).not.toHaveBeenCalled();
  });

  it('borne toujours la cible au tenant connecté', async () => {
    const response = await request();
    expect(response.status).toBe(200);
    expect(mocks.teamFindFirst).toHaveBeenCalledWith({
      where: {
        id: 'team-a',
        organizationId: 'org-a',
        avatarKind: 'IMAGE',
      },
      select: { avatarValue: true },
    });
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });

  it.each([
    '../secret.png',
    '/etc/passwd',
    'avatars/user.png',
    'team-avatars/payload.svg',
  ])('refuse le chemin %s avant le filesystem', async (avatarValue) => {
    mocks.teamFindFirst.mockResolvedValue({ avatarValue });
    const response = await request();
    expect(response.status).toBe(404);
    expect(mocks.lstat).not.toHaveBeenCalled();
    expect(mocks.readFile).not.toHaveBeenCalled();
  });

  it('refuse un lien symbolique', async () => {
    mocks.lstat.mockResolvedValue({
      isFile: () => true,
      isSymbolicLink: () => true,
    });
    const response = await request();
    expect(response.status).toBe(404);
    expect(mocks.readFile).not.toHaveBeenCalled();
  });

  it('masque une équipe étrangère ou absente', async () => {
    mocks.teamFindFirst.mockResolvedValue(null);
    const response = await request();
    expect(response.status).toBe(404);
    expect(mocks.lstat).not.toHaveBeenCalled();
  });
});
