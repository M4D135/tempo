// Constat S1 : le secret client SSO ne doit jamais entrer dans le journal
// d'audit par l'action « Période CP », et la migration de données retire la
// clé sso des anciens événements period.update, sans toucher au reste.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';

const auth = vi.hoisted(() => ({ requireUser: vi.fn() }));
vi.mock('@/server/auth', async (original) => ({ ...(await original<typeof import('@/server/auth')>()), requireUser: auth.requireUser }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const RUN = `audit-sso-${Date.now()}`;
const SECRET = 'S3CRET-client-oidc-NE-DOIT-PAS-FUITER';
const migration = readFileSync(join(process.cwd(), 'prisma/migrations/20261003120000_strip_sso_from_period_audit/migration.sql'), 'utf8');

describe.skipIf(!process.env.DATABASE_URL)('secret SSO et journal d’audit', () => {
  let organizationId = '';
  let admin: User;

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: RUN, slug: RUN } })).id;
    const role = await db.aclRole.create({ data: { organizationId, name: 'Administration', permissions: ['user.manage', 'leaveperiod.manage'] } });
    admin = await db.user.create({ data: { organizationId, email: `${RUN}-admin@test.local`, firstName: 'Ada', lastName: 'Admin' } });
    await db.userAclRole.create({ data: { userId: admin.id, roleId: role.id } });
  });
  afterAll(async () => {
    if (!organizationId) return;
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.userAclRole.deleteMany({ where: { user: { organizationId } } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.aclRole.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('l’action Période CP n’audite que ses deux réglages, jamais le secret SSO', async () => {
    const { setSsoSettings } = await import('@/server/services/sso-settings');
    await setSsoSettings(admin, { enabled: true, issuer: 'https://idp.exemple.fr', clientId: 'tempo', clientSecret: SECRET, scopes: 'openid email profile' });
    auth.requireUser.mockResolvedValue(admin);
    const { updateLeavePeriodAction } = await import('@/app/(app)/admin/periode-conges/actions');
    const form = new FormData();
    form.set('startMonth', '1'); form.set('startDay', '1'); form.set('inactivityProjectionMonths', '4');
    await expect(updateLeavePeriodAction({}, form)).resolves.toEqual({ ok: true });
    const event = await db.auditEvent.findFirstOrThrow({ where: { organizationId, action: 'period.update' } });
    expect(event.data).toEqual({ before: { leavePeriod: null, inactivityProjectionMonths: null },
      after: { leavePeriod: { startMonth: 1, startDay: 1 }, inactivityProjectionMonths: 4 } });
    const all = await db.auditEvent.findMany({ where: { organizationId }, select: { data: true } });
    expect(JSON.stringify(all)).not.toContain(SECRET);
  });

  // Constat S7 : le secret client est chiffré au repos et relu en clair
  // seulement en mémoire, pour l'échange avec le fournisseur.
  it('chiffre le secret client au repos et le relit pour la connexion', async () => {
    vi.stubEnv('SSO_SECRET_KEY', Buffer.alloc(32, 7).toString('base64'));
    try {
      const { setSsoSettings } = await import('@/server/services/sso-settings');
      await setSsoSettings(admin, { enabled: true, issuer: 'https://idp.exemple.fr', clientId: 'tempo', clientSecret: SECRET, scopes: 'openid email profile' });
      const stored = await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { settings: true } });
      expect(JSON.stringify(stored.settings)).not.toContain(SECRET);
      expect(JSON.stringify(stored.settings)).toContain('enc:v1:');
      const { openSsoSecret } = await import('@/server/sso-secret');
      expect(openSsoSecret(((stored.settings as { sso: { clientSecret: string } }).sso).clientSecret)).toBe(SECRET);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('la migration retire sso des anciens period.update, idempotente, sans toucher aux autres événements', async () => {
    const leaked = { before: { sso: { clientSecret: SECRET }, leavePeriod: { startMonth: 1, startDay: 1 } }, after: { sso: { clientSecret: SECRET }, inactivityProjectionMonths: 3 } };
    const old = await db.auditEvent.create({ data: { organizationId, action: 'period.update', subjectType: 'organization', subjectId: organizationId, data: leaked } });
    const other = await db.auditEvent.create({ data: { organizationId, action: 'other.event', subjectType: 'organization', subjectId: organizationId, data: leaked } });
    await db.$executeRawUnsafe(migration);
    await db.$executeRawUnsafe(migration);
    expect((await db.auditEvent.findUniqueOrThrow({ where: { id: old.id } })).data).toEqual({ before: { leavePeriod: { startMonth: 1, startDay: 1 } }, after: { inactivityProjectionMonths: 3 } });
    expect((await db.auditEvent.findUniqueOrThrow({ where: { id: other.id } })).data).toEqual(leaked);
  });
});
