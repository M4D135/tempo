import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { db } from '@/server/db';
import * as passwordTools from '@/server/auth-password';
import { getSessionUser, loginWithPassword } from '@/server/auth';
import { provisionDevLocalAdmin } from '@/server/services/dev-admin';
import { useSharedClient } from '../helpers/identity-sandbox';

const jar = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: () => jar.token ? { value: jar.token } : undefined,
    set: (_name: string, token: string) => { jar.token = token; },
    delete: () => { jar.token = undefined; },
  }),
  headers: async () => ({ get: () => null }),
}));
vi.mock('next/server', () => ({ after: (fn: () => unknown) => { void fn(); } }));

const OLD = 'Dedicated!OldSecret2026', NEW = 'Dedicated!NewSecret2026';
const realVerify = passwordTools.verifyPassword;
const keys = ['TEMPO_ENV', 'TEMPO_DEV_ADMIN_LOGIN', 'TEMPO_DEV_ADMIN_ORG', 'TEMPO_DEV_ADMIN_PASSWORD'] as const;
let saved: Record<string, string | undefined>;
let restore: () => void;
let actor: { id: string; organizationId: string }, adminId: string, login: string;

describe('connexion admin DEV : preuve locale et création de session atomiques', () => {
  beforeEach(async () => {
    saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    jar.token = undefined;
    restore = useSharedClient('synthetic-unused-authority-token');
    process.env.TEMPO_ENV = 'dev';
    const run = randomUUID();
    login = `login-race-${run}`;
    const org = await db.organization.create({ data: { slug: run, name: 'Fixture admin DEV' } });
    actor = await db.user.create({ data: { organizationId: org.id, email: `${run}@example.test`, firstName: 'Admin', lastName: 'Opérateur', isSuperAdmin: true }, select: { id: true, organizationId: true } });
    process.env.TEMPO_DEV_ADMIN_LOGIN = login;
    process.env.TEMPO_DEV_ADMIN_ORG = org.id;
    process.env.TEMPO_DEV_ADMIN_PASSWORD = OLD;
    await provisionDevLocalAdmin(actor);
    adminId = (await db.user.findUniqueOrThrow({ where: { email: login }, select: { id: true } })).id;
  });
  afterEach(() => {
    vi.restoreAllMocks(); restore();
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  afterAll(async () => { await db.$disconnect(); });

  it('refuse une preuve bcrypt ancienne si la rotation a déjà révoqué les sessions', async () => {
    vi.spyOn(passwordTools, 'verifyPassword').mockImplementationOnce(async (value, hash) => {
      const valid = await realVerify(value, hash);
      process.env.TEMPO_DEV_ADMIN_PASSWORD = NEW;
      await provisionDevLocalAdmin(actor);
      return valid;
    });
    expect(await loginWithPassword(login, OLD)).toMatchObject({ ok: false });
    expect(jar.token).toBeUndefined();
    expect(await db.session.count({ where: { userId: adminId } })).toBe(0);
    expect(await loginWithPassword(login, NEW)).toMatchObject({ ok: true, user: { id: adminId } });
    expect(await getSessionUser()).toMatchObject({ id: adminId });
  });

  it.each(['disabled', 'demoted', 'relinked', 'different-configured-tenant'] as const)(
    'refuse une éligibilité modifiée après bcrypt : %s', async (change) => {
      vi.spyOn(passwordTools, 'verifyPassword').mockImplementationOnce(async (value, hash) => {
        const valid = await realVerify(value, hash);
        if (change === 'disabled') await db.user.update({ where: { id: adminId }, data: { status: 'DISABLED' } });
        if (change === 'demoted') await db.user.update({ where: { id: adminId }, data: { isSuperAdmin: false } });
        if (change === 'relinked') await db.user.update({ where: { id: adminId }, data: { identitySource: 'shared', identitySubjectId: 'synthetic-new-subject' } });
        if (change === 'different-configured-tenant') process.env.TEMPO_DEV_ADMIN_ORG = 'unrelated-tenant';
        return valid;
      });
      expect(await loginWithPassword(login, OLD)).toMatchObject({ ok: false });
      expect(jar.token).toBeUndefined();
      expect(await db.session.count({ where: { userId: adminId } })).toBe(0);
    },
  );

  it('une rotation après le commit révoque la session et le secret reste privé', async () => {
    const result = await loginWithPassword(login, OLD);
    expect(result).toMatchObject({ ok: true, user: { id: adminId } });
    if (result.ok) expect(result.user).not.toHaveProperty('passwordHash');
    expect(await getSessionUser()).toMatchObject({ id: adminId });
    process.env.TEMPO_DEV_ADMIN_PASSWORD = NEW;
    await provisionDevLocalAdmin(actor);
    expect(await db.session.count({ where: { userId: adminId } })).toBe(0);
    expect(await getSessionUser()).toBeNull();
  });
});
