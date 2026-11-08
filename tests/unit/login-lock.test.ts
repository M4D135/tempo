// Constat S5 : dix échecs depuis une adresse ne verrouillent plus la victime
// ailleurs ; courriel et mot de passe ont une longueur maximale.
import bcrypt from 'bcryptjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ ip: '203.0.113.50', user: vi.fn(), session: vi.fn(), login: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers({ 'x-forwarded-for': mocks.ip })),
  cookies: vi.fn(async () => ({ set: vi.fn(), get: vi.fn(), delete: vi.fn() })),
}));
vi.mock('next/server', () => ({ after: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { info: mocks.info, warn: mocks.warn } }));
vi.mock('@/server/db', () => ({ db: { user: { findUnique: mocks.user }, session: { create: mocks.session } } }));

import { loginWithPassword } from '@/server/auth';

describe('verrou de connexion', () => {
  const hash = bcrypt.hashSync('le-bon-mot-de-passe', 4);
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user.mockResolvedValue({ id: 'victim', organizationId: 'org', email: 'victime@example.test', status: 'ACTIVE', passwordHash: hash });
    mocks.session.mockResolvedValue({});
  });

  it('dix échecs depuis une adresse n’empêchent pas la victime de se connecter ailleurs', async () => {
    mocks.ip = '203.0.113.51';
    for (let index = 0; index < 10; index++) await expect(loginWithPassword('victime@example.test', 'mauvais')).resolves.toMatchObject({ ok: false });
    await expect(loginWithPassword('victime@example.test', 'mauvais')).resolves.toEqual({ ok: false, error: expect.stringContaining('Trop de tentatives') });
    mocks.ip = '198.51.100.52';
    await expect(loginWithPassword('victime@example.test', 'le-bon-mot-de-passe')).resolves.toMatchObject({ ok: true });
    // Journal E §9 : IP et identifiant haché, jamais le courriel saisi.
    expect(mocks.info).toHaveBeenCalledWith({ ip: '203.0.113.51', account: expect.stringMatching(/^[0-9a-f]{16}$/) }, 'auth.login_failed');
    expect(mocks.warn).toHaveBeenCalledWith({ ip: '203.0.113.51', account: expect.stringMatching(/^[0-9a-f]{16}$/) }, 'auth.rate_limited');
    expect(JSON.stringify([...mocks.info.mock.calls, ...mocks.warn.mock.calls])).not.toContain('victime@');
  });

  it('refuse sans calcul un courriel ou un mot de passe démesurés', async () => {
    mocks.ip = '203.0.113.53';
    const { loginAction } = await import('@/app/(public)/login/actions');
    const form = (email: string, password: string) => { const data = new FormData(); data.set('email', email); data.set('password', password); return data; };
    await expect(loginAction({}, form(`${'a'.repeat(320)}@example.test`, 'x'))).resolves.toMatchObject({ error: expect.any(String) });
    await expect(loginAction({}, form('victime@example.test', 'x'.repeat(201)))).resolves.toMatchObject({ error: expect.any(String) });
    expect(mocks.user).not.toHaveBeenCalled();
    await expect(loginWithPassword('victime@example.test', 'x'.repeat(5000))).resolves.toMatchObject({ ok: false });
    expect(mocks.user).not.toHaveBeenCalled();
  });
});
