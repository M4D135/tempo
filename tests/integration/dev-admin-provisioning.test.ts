import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { db } from '@/server/db';
import { provisionDevLocalAdmin } from '@/server/services/dev-admin';
import * as password from '@/server/auth-password';
import { getSessionUser, loginWithPassword } from '@/server/auth';

const jar = vi.hoisted(() => ({ token: '' }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: () => jar.token ? { value: jar.token } : undefined,
    set: (_name: string, value: string) => { jar.token = value; },
    delete: () => { jar.token = ''; },
  }),
  headers: async () => ({ get: () => null }),
}));
vi.mock('next/server', () => ({ after: (fn: () => void) => { void fn(); } }));

const realHash = password.hashPassword;
const OLD_SECRET = 'Synthetic-old-review-secret';
const NEW_SECRET = 'Synthetic-rotated-review-secret';
let organizationId: string;
let login: string;
let actor: { id: string; organizationId: string };

beforeEach(async () => {
  jar.token = '';
  vi.stubEnv('TEMPO_ENV', 'dev');
  vi.stubEnv('TEMPO_IDENTITY_AUTHORITY', 'shared');
  vi.stubEnv('TEMPO_IDENTITY_AUTHORITY_HOST', '0');
  const key = randomUUID();
  const org = await db.organization.create({ data: { name: 'DEV admin test', slug: `dev-admin-${key}` } });
  organizationId = org.id;
  actor = await db.user.create({
    data: {
      organizationId, email: `actor-${key}@example.test`, firstName: 'Review', lastName: 'Actor',
      isSuperAdmin: true, status: 'ACTIVE',
    },
    select: { id: true, organizationId: true },
  });
  login = `review-admin-${key}`;
  vi.stubEnv('TEMPO_DEV_ADMIN_ORG', organizationId);
  vi.stubEnv('TEMPO_DEV_ADMIN_LOGIN', login);
  vi.stubEnv('TEMPO_DEV_ADMIN_PASSWORD', OLD_SECRET);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(async () => { await db.$disconnect(); });

async function createPriorSession(userId: string): Promise<void> {
  jar.token = randomUUID();
  await db.session.create({
    data: {
      id: createHash('sha256').update(jar.token).digest('hex'), userId,
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
}

// PostgreSQL réel : seules les entrées/sorties de cookies et le point de
// synchronisation de bcrypt sont simulés, jamais les écritures ou l’autorisation.
test('rotating the dedicated DEV secret revokes every prior session', async () => {
  await provisionDevLocalAdmin(actor);
  const admin = await db.user.findUniqueOrThrow({ where: { email: login } });
  await createPriorSession(admin.id);
  await createPriorSession(admin.id);
  expect((await getSessionUser())?.id).toBe(admin.id);

  process.env.TEMPO_DEV_ADMIN_PASSWORD = NEW_SECRET;
  await provisionDevLocalAdmin(actor);
  expect(await db.session.count({ where: { userId: admin.id } })).toBe(0);
  expect(await getSessionUser()).toBeNull();
  expect((await loginWithPassword(login, OLD_SECRET)).ok).toBe(false);
  expect((await loginWithPassword(login, NEW_SECRET)).ok).toBe(true);
});

test('refuses actor revoked after request starts, before provisioning transaction', async () => {
  vi.spyOn(password, 'hashPassword').mockImplementationOnce(async (value: string) => {
    await db.user.update({ where: { id: actor.id }, data: { isSuperAdmin: false, status: 'DISABLED' } });
    return realHash(value);
  });
  await expect(provisionDevLocalAdmin(actor)).rejects.toMatchObject({ code: 'forbidden' });
  const revoked = await db.user.findUniqueOrThrow({ where: { id: actor.id } });
  expect(revoked.isSuperAdmin).toBe(false);
  expect(revoked.status).toBe('DISABLED');
  expect(await db.user.count({ where: { email: login } })).toBe(0);
  expect(await db.auditEvent.count({ where: { organizationId, action: 'identity.dev_admin_provisioned' } })).toBe(0);
});

test('refuses provisioning outside configured DEV organization', async () => {
  const configured = await db.organization.create({ data: { name: 'Other org', slug: `other-${randomUUID()}` } });
  process.env.TEMPO_DEV_ADMIN_ORG = configured.id;
  await expect(provisionDevLocalAdmin(actor)).rejects.toMatchObject({ code: 'dev_admin_organization' });
  expect(await db.user.count({ where: { email: login } })).toBe(0);
});

test('requires operator organization but keeps missing-secret failure actionable', async () => {
  delete process.env.TEMPO_DEV_ADMIN_ORG;
  delete process.env.TEMPO_DEV_ADMIN_PASSWORD;
  await expect(provisionDevLocalAdmin(actor)).rejects.toMatchObject({ code: 'dev_admin_secret' });
  process.env.TEMPO_DEV_ADMIN_PASSWORD = OLD_SECRET;
  await expect(provisionDevLocalAdmin(actor)).rejects.toMatchObject({ code: 'dev_admin_organization' });
  expect(await db.user.count({ where: { email: login } })).toBe(0);
});

test('refuses shared host but permits preparation in local DEV mode with configured slug', async () => {
  process.env.TEMPO_IDENTITY_AUTHORITY_HOST = '1';
  await expect(provisionDevLocalAdmin(actor)).rejects.toMatchObject({ code: 'dev_admin_environment' });
  process.env.TEMPO_IDENTITY_AUTHORITY = 'local';
  const org = await db.organization.findUniqueOrThrow({ where: { id: organizationId } });
  process.env.TEMPO_DEV_ADMIN_ORG = org.slug;
  expect((await provisionDevLocalAdmin(actor)).created).toBe(true);
  expect((await db.user.findUniqueOrThrow({ where: { email: login } })).organizationId).toBe(organizationId);
});

test.each(['deleted', 'demoted', 'shared-subject'] as const)('refuses to revive an ineligible %s dedicated account', async (state) => {
  await provisionDevLocalAdmin(actor);
  const before = await db.user.update({
    where: { email: login },
    data: state === 'deleted' ? { deletedAt: new Date() }
      : state === 'demoted' ? { isSuperAdmin: false }
        : { identitySubjectId: `subject-${randomUUID()}` },
  });
  process.env.TEMPO_DEV_ADMIN_PASSWORD = NEW_SECRET;
  await expect(provisionDevLocalAdmin(actor)).rejects.toMatchObject({ code: 'dev_admin_collision' });
  const after = await db.user.findUniqueOrThrow({ where: { id: before.id } });
  expect(after.passwordHash).toBe(before.passwordHash);
  expect(after.isSuperAdmin).toBe(before.isSuperAdmin);
  expect(after.deletedAt).toEqual(before.deletedAt);
  expect(after.identitySubjectId).toBe(before.identitySubjectId);
});

test('refuses a malformed login that the login form cannot accept', async () => {
  process.env.TEMPO_DEV_ADMIN_LOGIN = 'admin avec espaces';
  await expect(provisionDevLocalAdmin(actor)).rejects.toMatchObject({ code: 'dev_admin_login' });
  expect(await db.user.count({ where: { email: 'admin avec espaces' } })).toBe(0);
});
