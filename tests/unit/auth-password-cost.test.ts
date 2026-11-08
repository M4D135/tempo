import bcrypt from 'bcryptjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ user: vi.fn(), verify: vi.fn(), session: vi.fn() }));
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers()),
  cookies: vi.fn(async () => ({ set: vi.fn() })),
}));
vi.mock('next/server', () => ({ after: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock('@/server/db', () => ({
  db: { user: { findUnique: mocks.user }, session: { create: mocks.session } },
}));
vi.mock('@/server/auth-password', async (original) => ({
  ...(await original<typeof import('@/server/auth-password')>()),
  verifyPassword: mocks.verify,
}));
import { loginWithPassword } from '@/server/auth';

describe('coût du login sans mot de passe local', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verify.mockImplementation((password: string, hash: string) => bcrypt.compare(password, hash));
  });
  it('un mot de passe correct ne reconnecte pas un compte supprimé', async () => {
    mocks.user.mockResolvedValue({ id: 'deleted', status: 'ACTIVE', passwordHash: 'synthetic', deletedAt: new Date() });
    mocks.verify.mockResolvedValue(true);
    await expect(loginWithPassword('deleted@example.test', 'password')).resolves.toEqual({ ok: false, error: 'Identifiants incorrects.' });
    expect(mocks.session).not.toHaveBeenCalled();
  });

  it.each([null, { status: 'ACTIVE', passwordHash: null }])(
    'effectue une vraie comparaison bcrypt coût 12 sans créer de session (%j)',
    async (user) => {
      mocks.user.mockResolvedValue(user);
      await expect(loginWithPassword('synthetic@example.test', 'synthetic-password')).resolves.toEqual({
        ok: false, error: 'Identifiants incorrects.',
      });
      expect(mocks.verify).toHaveBeenCalledOnce();
      const hash = mocks.verify.mock.calls[0][1] as string;
      // bcrypt court-circuite les hashes mal formés avant son travail coûteux.
      expect(hash).toMatch(/^\$2[aby]\$12\$[./A-Za-z0-9]{53}$/);
      expect(bcrypt.getRounds(hash)).toBe(12);
      expect(mocks.session).not.toHaveBeenCalled();
    },
  );
});
