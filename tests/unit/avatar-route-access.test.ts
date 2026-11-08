import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  findUser: vi.fn(),
  lstat: vi.fn(),
  readFile: vi.fn(),
  uploadsDir: vi.fn(() => '/safe/uploads'),
}));

vi.mock('@/server/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/auth')>();
  return { ...actual, requireUser: mocks.requireUser };
});
vi.mock('@/server/db', () => ({
  db: { user: { findFirst: mocks.findUser } },
}));
vi.mock('@/server/uploads', () => ({ uploadsDir: mocks.uploadsDir }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, lstat: mocks.lstat, readFile: mocks.readFile };
});

import { AuthError } from '@/server/auth';
import { GET } from '@/app/avatars/[userId]/route';

const request = () => GET(
  new Request('http://tempo.test/avatars/user-2'),
  { params: Promise.resolve({ userId: 'user-2' }) },
);

describe('accès privé aux avatars importés', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue({
      id: 'viewer',
      organizationId: 'org-a',
    });
    mocks.findUser.mockResolvedValue({ avatarImage: 'avatars/random.png' });
    mocks.lstat.mockResolvedValue({
      isFile: () => true,
      isSymbolicLink: () => false,
    });
    mocks.readFile.mockResolvedValue(Buffer.from([1, 2, 3]));
  });

  it('propage le refus d’authentification sans consulter le tenant cible', async () => {
    mocks.requireUser.mockRejectedValue(new AuthError(
      403,
      'Vous devez choisir un nouveau mot de passe.',
    ));

    const response = await request();

    expect(response.status).toBe(403);
    expect(mocks.findUser).not.toHaveBeenCalled();
  });

  it('borne la cible au tenant et désactive le cache et le sniffing', async () => {
    const response = await request();

    expect(response.status).toBe(200);
    expect(mocks.findUser).toHaveBeenCalledWith({
      where: { id: 'user-2', organizationId: 'org-a' },
      select: { avatarImage: true },
    });
    expect(mocks.lstat).toHaveBeenCalledWith('/safe/uploads/avatars/random.png');
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });

  it.each([
    '../secret.png',
    '/etc/passwd',
    'team-avatars/team.png',
    'avatars/payload.svg',
  ])('refuse le chemin %s avant le filesystem', async (avatarImage) => {
    mocks.findUser.mockResolvedValue({ avatarImage });

    const response = await request();

    expect(response.status).toBe(404);
    expect(mocks.lstat).not.toHaveBeenCalled();
    expect(mocks.readFile).not.toHaveBeenCalled();
  });

  it('refuse un lien symbolique sans lire sa cible', async () => {
    mocks.lstat.mockResolvedValue({
      isFile: () => true,
      isSymbolicLink: () => true,
    });

    const response = await request();

    expect(response.status).toBe(404);
    expect(mocks.readFile).not.toHaveBeenCalled();
  });

  it('masque un utilisateur étranger ou absent', async () => {
    mocks.findUser.mockResolvedValue(null);

    const response = await request();

    expect(response.status).toBe(404);
    expect(mocks.lstat).not.toHaveBeenCalled();
  });
});
