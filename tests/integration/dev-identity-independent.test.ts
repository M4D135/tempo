import { beforeAll, afterAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, stat, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runIdentityDevMigrationCli } from '../../scripts/migrate-identity-dev';
import { hashPassword } from '@/server/auth-password';
import { postTransaction } from '@/server/services/balances';
import { withSerializable } from '@/server/services/transactions';
import { createSubject } from '@/server/identity/store';
import { provisionDevAccountFromAuthority } from '@/server/services/identity-admin';
import { createDisposableStore, installAuthorityTransport, useSharedClient, type DisposableStore, type AuthorityTransport } from '../helpers/identity-sandbox';

const outputFailure = vi.hoisted(() => ({ enabled: false }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
    if (outputFailure.enabled && String(args[0]).endsWith('receipt.stamp')) throw Object.assign(new Error('synthetic denied receipt'), { code: 'EACCES' });
    return fs.writeFile(...args);
  } };
});
const local = vi.hoisted(() => ({ client: null as import('@/generated/prisma/client').PrismaClient | null }));
vi.mock('@/server/db', () => ({ db: new Proxy({}, { get(_t, key) {
  if (!local.client) throw new Error('Fixture privée absente');
  const value = Reflect.get(local.client, key); return typeof value === 'function' ? value.bind(local.client) : value;
} }) }));
const base = process.env.DATABASE_URL;
const saved = { ...process.env };
let dev: DisposableStore, host: DisposableStore, transport: AuthorityTransport, undo: () => void;
let sequence = 0;
const PASSWORD = 'Synthetic-independent-dev-password42!';
beforeAll(async () => {
  if (!base) throw new Error('Base loopback _test requise, aucun skip.');
  const d = await createDisposableStore(base, 'tempo_independent_dev');
  const h = await createDisposableStore(base, 'tempo_independent_host');
  if (!d || !h) throw new Error('Deux vraies bases jetables requises.');
  dev = d; host = h; local.client = dev.client;
  transport = installAuthorityTransport(host.client, { read: 'independent-read', write: 'independent-write' });
}, 300000);
afterAll(async () => { transport?.restore(); await host?.close(); await dev?.close(); local.client = null; });
beforeEach(() => { sequence++; undo = useSharedClient('independent-read'); Object.assign(process.env, { DATABASE_URL: dev.url, TEMPO_ENV: 'dev', TEMPO_DEV_ADMIN_PASSWORD: PASSWORD }); });
afterEach(() => { undo(); for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved); vi.restoreAllMocks(); });
async function fixture() {
  const key = `independent-${Date.now()}-${sequence}`;
  const org = await dev.client.organization.create({ data: { slug: key, name: 'Données DEV conservées' } });
  const admin = await dev.client.user.create({ data: { organizationId: org.id, email: `${key}-admin`, firstName: 'Admin', lastName: 'DEV', status: 'ACTIVE', isSuperAdmin: true, identitySource: 'dev-local', passwordHash: await hashPassword(PASSWORD) } });
  Object.assign(process.env, { TEMPO_DEV_ADMIN_LOGIN: admin.email, TEMPO_DEV_ADMIN_ORG: org.id, TEMPO_DEV_SELF_PROVISION_ORG: org.id });
  const email = `${key}@example.test`;
  const user = await dev.client.user.create({ data: { organizationId: org.id, email, firstName: 'Métier', lastName: 'Conservé', role: 'ADMIN', isSuperAdmin: true, passwordHash: 'old-local-credential', mustChangePassword: true } });
  await dev.client.session.createMany({ data: [admin, user].map((u) => ({ id: `${key}-${u.id}`, userId: u.id, expiresAt: new Date(Date.now()+60000) })) });
  const principal = await host.client.organization.create({ data: { slug: org.slug, name: 'Principal indépendant' } });
  const subject = await createSubject({ email, password: PASSWORD }, host.client);
  if (subject.kind !== 'created') throw new Error('fixture subject');
  const hostUser = await host.client.user.create({ data: { organizationId: principal.id, email, firstName: 'Hôte', lastName: 'Indépendant', identitySource: 'shared', identitySubjectId: subject.subject.id } });
  const type = await dev.client.leaveType.create({ data: { organizationId: org.id, code: 'CP', label: 'Congés' } });
  const account = await dev.client.leaveBalanceAccount.create({ data: { userId: user.id, leaveTypeId: type.id, periodStart: '2026-01-01', periodEnd: '2026-12-31' } });
  await withSerializable((tx) => postTransaction(tx, { accountId: account.id, quantity: 8, type: 'ALLOCATION', sourceKey: key, effectiveDate: '2026-01-01', createdById: admin.id }));
  const team = await dev.client.team.create({ data: { organizationId: org.id, name: 'Équipe intacte' } });
  await dev.client.teamMembership.create({ data: { userId: user.id, teamId: team.id } });
  const role = await dev.client.aclRole.create({ data: { organizationId: org.id, name: 'Rôle intact', permissions: ['request.view.self'] } });
  await dev.client.userAclRole.create({ data: { userId: user.id, roleId: role.id } });
  return { org, admin, user, hostUser, principal, key };
}
async function call(f: Awaited<ReturnType<typeof fixture>>, output: string, confirmation = `RETIRER CONNEXIONS DEV dev:${dev.databaseName}:${f.org.id}`) {
  await runIdentityDevMigrationCli(['prepare-independent', '--actor', f.admin.id, '--organization', f.org.id, '--confirmation', confirmation, '--output', output]);
}
describe('préparation explicite d’un DEV indépendant sans correspondance inventée', () => {
  it('CLI réelle conserve métier/admin et refuse de fusionner un courriel identique entre les deux bases', async () => {
    const f = await fixture();
    expect(f.org.id).not.toBe(f.principal.id); expect(f.user.id).not.toBe(f.hostUser.id);
    const business = async () => ({ account: await dev.client.leaveBalanceAccount.findMany({ where: { userId: f.user.id } }), ledger: await dev.client.leaveBalanceTransaction.findMany({ where: { account: { userId: f.user.id } } }), teams: await dev.client.teamMembership.findMany({ where: { userId: f.user.id } }), acl: await dev.client.userAclRole.findMany({ where: { userId: f.user.id } }) });
    const before = await business(), hostBefore = await host.client.identitySubject.findMany();
    const adminBefore = await dev.client.user.findUniqueOrThrow({ where: { id: f.admin.id } });
    const dir = await mkdtemp(path.join(tmpdir(), 'tempo-independent-')); const output = path.join(dir, 'receipt.stamp');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(call(f, output)).resolves.toBeUndefined();
      const receipt = await readFile(output, 'utf8');
      expect(receipt).toContain('preparation=identity-independent-credentials-v1\ncompleted=1\n');
      expect(receipt).toContain(`organization=${f.org.id}\n`); expect(receipt).toMatch(/digest=[a-f0-9]{64}\n/);
      expect(receipt).not.toMatch(/anonymized|manifest/); expect((await stat(output)).mode & 0o777).toBe(0o600);
      expect(await business()).toEqual(before); expect(await host.client.identitySubject.findMany()).toEqual(hostBefore);
      expect(await dev.client.user.findUniqueOrThrow({ where: { id: f.admin.id } })).toEqual(adminBefore);
      expect(await dev.client.user.findUniqueOrThrow({ where: { id: f.user.id } })).toMatchObject({ passwordHash: null, identitySubjectId: null, identitySource: 'local', isSuperAdmin: true });
      expect(await dev.client.session.count({ where: { userId: f.user.id } })).toBe(0); expect(await dev.client.session.count({ where: { userId: f.admin.id } })).toBe(1);
      const audit = await dev.client.auditEvent.findFirstOrThrow({ where: { organizationId: f.org.id, action: 'identity.dev_independent_credentials_prepared' } });
      expect(audit.data).toMatchObject({ preparation: 'identity-independent-credentials-v1', retiredHashes: 1, revokedSessions: 1 });
      expect(audit.data).not.toHaveProperty('manifestSha256');
      expect(await provisionDevAccountFromAuthority({ login: f.user.email, password: PASSWORD })).toEqual({ ok: false, reason: 'email_taken' });
      expect(await dev.client.user.count({ where: { organizationId: f.org.id } })).toBe(2);
      await expect(call(f, output)).rejects.toThrow();
    } finally { await rm(dir, { recursive: true }); }
  });
  it('refuse configuration, acteur, cible, confirmation et autorité incohérents sans retirer de connexion', async () => {
    const f = await fixture(), directory = await mkdtemp(path.join(tmpdir(), 'tempo-independent-refus-'));
    const output = path.join(directory, 'absent.stamp');
    const unchanged = async () => {
      expect((await dev.client.user.findUniqueOrThrow({ where: { id: f.user.id } })).passwordHash).toBe('old-local-credential');
      expect(await dev.client.session.count({ where: { userId: f.user.id } })).toBe(1);
      await expect(stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
    };
    try {
      await expect(call(f, output, 'confirmation incorrecte')).rejects.toMatchObject({ code: 'identity_preparation_confirmation' });
      for (const [key, value] of [
        ['TEMPO_ENV', 'prod'], ['TEMPO_IDENTITY_AUTHORITY_HOST', '1'], ['TEMPO_IDENTITY_HOST_TOKEN', 'forbidden-write'],
        ['TEMPO_DEV_ADMIN_ORG', 'foreign-organization'], ['TEMPO_DEV_ADMIN_PASSWORD', 'wrong-secret'], ['TEMPO_DEV_ADMIN_LOGIN', 'wrong-admin'],
        ['DATABASE_URL', 'postgresql://invalid:invalid@192.0.2.1/tempo_dev'],
      ]) {
        const previous = process.env[key]; process.env[key] = value;
        try { await expect(call(f, output)).rejects.toThrow(); await unchanged(); }
        finally { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; }
      }
      for (const patch of [{ status: 'DISABLED' as const }, { isSuperAdmin: false }, { deletedAt: new Date() }]) {
        await dev.client.user.update({ where: { id: f.admin.id }, data: patch });
        try { await expect(call(f, output)).rejects.toMatchObject({ code: 'forbidden' }); await unchanged(); }
        finally { await dev.client.user.update({ where: { id: f.admin.id }, data: { status: 'ACTIVE', isSuperAdmin: true, deletedAt: null } }); }
      }
      const subject = await createSubject({ email: `${f.key}-unexpected@example.test`, password: PASSWORD }, dev.client);
      if (subject.kind !== 'created') throw new Error('fixture');
      try { await expect(call(f, output)).rejects.toMatchObject({ code: 'identity_preparation_store' }); await unchanged(); }
      finally { await dev.client.identitySubject.delete({ where: { id: subject.subject.id } }); }
      transport.offline();
      try { await expect(call(f, output)).rejects.toThrow(); await unchanged(); } finally { transport.online(); }
    } finally { await rm(directory, { recursive: true }); }
  });

  it('borne le retrait au tenant et rollback credentials/sessions si son audit échoue', async () => {
    const f = await fixture(), directory = await mkdtemp(path.join(tmpdir(), 'tempo-independent-rollback-'));
    const output = path.join(directory, 'receipt.stamp');
    const otherOrg = await dev.client.organization.create({ data: { name: 'Autre tenant', slug: `${f.key}-other` } });
    const other = await dev.client.user.create({ data: { organizationId: otherOrg.id, email: `${f.key}-other@example.test`, firstName: 'Autre', lastName: 'Personne', passwordHash: 'foreign-hash' } });
    await dev.client.session.create({ data: { id: `${f.key}-foreign-session`, userId: other.id, expiresAt: new Date(Date.now()+60000) } });
    const foreignBefore = await dev.client.user.findUniqueOrThrow({ where: { id: other.id } });
    await dev.client.$executeRawUnsafe(`CREATE FUNCTION public.fixture_independent_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='identity.dev_independent_credentials_prepared' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END $$`);
    await dev.client.$executeRawUnsafe('CREATE TRIGGER fixture_independent_audit_failure BEFORE INSERT ON "AuditEvent" FOR EACH ROW EXECUTE FUNCTION public.fixture_independent_audit_failure()');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(call(f, output)).rejects.toThrow('synthetic audit failure');
      expect((await dev.client.user.findUniqueOrThrow({ where: { id: f.user.id } })).passwordHash).toBe('old-local-credential');
      expect(await dev.client.session.count({ where: { userId: f.user.id } })).toBe(1);
      await expect(stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
      await dev.client.$executeRawUnsafe('DROP TRIGGER fixture_independent_audit_failure ON "AuditEvent"');
      await call(f, output);
      expect(await dev.client.user.findUniqueOrThrow({ where: { id: other.id } })).toEqual(foreignBefore);
      expect(await dev.client.session.count({ where: { userId: other.id } })).toBe(1);
    } finally {
      await dev.client.$executeRawUnsafe('DROP TRIGGER IF EXISTS fixture_independent_audit_failure ON "AuditEvent"');
      await dev.client.$executeRawUnsafe('DROP FUNCTION public.fixture_independent_audit_failure()');
      await rm(directory, { recursive: true });
    }
  });

  it('refuse un parent public avant effet et distingue échec de reçu après commit avec reprise idempotente', async () => {
    const f = await fixture(), directory = await mkdtemp(path.join(tmpdir(), 'tempo-independent-receipt-'));
    const output = path.join(directory, 'receipt.stamp');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await chmod(directory, 0o755);
      await expect(call(f, output)).rejects.toThrow('receipt-directory');
      expect((await dev.client.user.findUniqueOrThrow({ where: { id: f.user.id } })).passwordHash).toBe('old-local-credential');
      expect(await dev.client.session.count({ where: { userId: f.user.id } })).toBe(1);
      await chmod(directory, 0o700); outputFailure.enabled = true;
      await expect(call(f, output)).rejects.toMatchObject({ code: 'identity_receipt_unwritten' });
      expect((await dev.client.user.findUniqueOrThrow({ where: { id: f.user.id } })).passwordHash).toBeNull();
      expect(await dev.client.session.count({ where: { userId: f.user.id } })).toBe(0);
      await expect(stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
      outputFailure.enabled = false;
      await call(f, path.join(directory, 'retry.stamp'));
      expect(await dev.client.auditEvent.count({ where: { organizationId: f.org.id, action: 'identity.dev_independent_credentials_prepared' } })).toBe(2);
      expect(await readFile(path.join(directory, 'retry.stamp'), 'utf8')).toContain('preparation=identity-independent-credentials-v1');
    } finally { outputFailure.enabled = false; await chmod(directory, 0o700); await rm(directory, { recursive: true }); }
  });

});
