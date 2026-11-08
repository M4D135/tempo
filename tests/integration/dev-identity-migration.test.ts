import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runIdentityDevMigrationCli } from '../../scripts/migrate-identity-dev';
import { db } from '@/server/db';
import { hashPassword } from '@/server/auth-password';
import { getSessionUser, loginWithPassword, invalidateRevocationCache } from '@/server/auth';
import { createSubject, setPasswordSubject } from '@/server/identity/store';
import { exportDevIdentityMapping, migrateExistingDevIdentities, prepareDevIdentityCredentials } from '@/server/services/dev-identity-migration';
import { postTransaction } from '@/server/services/balances';
import { withSerializable } from '@/server/services/transactions';
import { createDisposableStore, installAuthorityTransport, useSharedClient, useSharedHost as configureSharedHost,
  type DisposableStore, type AuthorityTransport, NO_CREATEDB } from '../helpers/identity-sandbox';

// Le magasin DEV doit être vide par invariant de préparation. Une base privée
// évite d'effacer ou d'ignorer les IdentitySubject légitimes des autres suites.
const localStore = vi.hoisted(() => ({ client: null as import('@/generated/prisma/client').PrismaClient | null }));
vi.mock('@/server/db', () => ({
  db: new Proxy({}, {
    get(_target, key) {
      const client = localStore.client;
      if (!client) throw new Error('La fixture DEV privée n’est pas initialisée.');
      const value = Reflect.get(client, key, client);
      return typeof value === 'function' ? value.bind(client) : value;
    },
  }),
}));
const jar = vi.hoisted(() => ({ token: undefined as string | undefined, ip: '198.51.100.10' }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => jar.token ? { value: jar.token } : undefined,
    set: (_name: string, token: string) => { jar.token = token; }, delete: () => { jar.token = undefined; } }),
  headers: async () => ({ get: (key: string) => key === 'x-forwarded-for' ? jar.ip : 'migration-test' }),
}));
vi.mock('next/server', () => ({ after: (fn: () => unknown) => { void fn(); } }));
const base = process.env.DATABASE_URL;
const RUN = `dim${Date.now()}`;
const PW = 'Principal!Migration2026';
const READ = 'read-migration-fixture', WRITE = 'write-migration-fixture';

describe.skipIf(!base)('liaison opérateur de copie DEV existante (deux vraies bases)', () => {
  let local: DisposableStore | null = null, host: DisposableStore | null = null, transport: AuthorityTransport | null = null;
  let restore: () => void = () => {};
  let seq = 0;
  const env = ['TEMPO_ENV', 'TEMPO_DEV_ADMIN_LOGIN', 'TEMPO_DEV_ADMIN_ORG', 'TEMPO_DEV_SELF_PROVISION_ORG'] as const;
  let saved: Record<string, string | undefined> = {};
  beforeAll(async () => {
    local = await createDisposableStore(base!, 'tempo_dev_mapping_client');
    if (!local) return;
    localStore.client = local.client;
    host = await createDisposableStore(base!, 'tempo_dev_mapping_host');
    if (host) transport = installAuthorityTransport(host.client, { read: READ, write: WRITE });
    process.env.DATABASE_URL = local.url;
  }, 300_000);
  afterAll(async () => {
    transport?.restore();
    try { await host?.close(); }
    finally {
      try { await local?.close(); }
      finally { localStore.client = null; process.env.DATABASE_URL = base; }
    }
  });
  beforeEach(() => {
    seq++; jar.token = undefined; jar.ip = `198.51.100.${seq + 10}`;
    saved = Object.fromEntries(env.map((key) => [key, process.env[key]]));
    process.env.TEMPO_ENV = 'dev'; delete process.env.TEMPO_DEV_SELF_PROVISION_ORG;
    restore = useSharedClient(READ); transport?.online(); invalidateRevocationCache();
  });
  afterEach(() => {
    restore(); for (const key of env) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    transport?.online(); invalidateRevocationCache();
  });
  async function fixture(count = 1) {
    const organizationId = `${RUN}-org-${seq}`, slug = `${RUN}-slug-${seq}`;
    await db.organization.create({ data: { id: organizationId, slug, name: 'Copie' } });
    await host!.client.organization.create({ data: { id: organizationId, slug, name: 'Principal' } });
    const hostActor = await host!.client.user.create({ data: { organizationId, email: `${RUN}-hostadmin-${seq}@example.test`, firstName: 'Admin', lastName: 'Hôte', isSuperAdmin: true } });
    const handle = `${RUN}-admin-${seq}`;
    process.env.TEMPO_DEV_ADMIN_LOGIN = handle; process.env.TEMPO_DEV_ADMIN_ORG = organizationId;
    const actor = await db.user.create({ data: { organizationId, email: handle, firstName: 'Admin', lastName: 'DEV',
      isSuperAdmin: true, identitySource: 'dev-local', passwordHash: await hashPassword('Dedicated!Admin42') } });
    const users = [];
    for (let i = 0; i < count; i++) {
      const email = `${RUN}-person-${seq}-${i}@example.test`;
      const created = await createSubject({ email, password: PW }, host!.client);
      if (created.kind !== 'created') throw new Error('fixture');
      const original = await host!.client.user.create({ data: { organizationId, email, firstName: 'Ada', lastName: 'Lovelace',
        identitySubjectId: created.subject.id, identitySource: 'shared' } });
      const local = await db.user.create({ data: { id: original.id, organizationId, createdAt: original.createdAt,
        email: `${RUN}-anonymous-${seq}-${i}@dev.invalid`, firstName: 'Personne', lastName: 'Anonyme',
        passwordHash: await hashPassword('Ancien!DevCommun42'), identitySource: 'local' } });
      users.push({ local, subject: created.subject, email });
    }
    const prev = process.env.TEMPO_ENV; process.env.TEMPO_ENV = 'prod';
    const undoHost = configureSharedHost(READ, WRITE);
    let receipt;
    try { receipt = await exportDevIdentityMapping({ actorId: hostActor.id, organizationId, userIds: users.map((u) => u.local.id) }, host!.client); }
    finally { undoHost(); process.env.TEMPO_ENV = prev; }
    return { actor, hostActor, organizationId, users, receipt,
      input: { actorId: actor.id, organizationId, contents: receipt.contents, expectedHostSha256: receipt.sha256 } };
  }
  it('retrouve le même compte anonymisé sans session et préserve soldes, équipe et ACL', async ({ skip }) => {
    if (!host) { skip(NO_CREATEDB); return; }
    const f = await fixture(); const { local, email } = f.users[0];
    const type = await db.leaveType.create({ data: { organizationId: f.organizationId, code: 'CP', label: 'Congés' } });
    const year = new Date().getUTCFullYear();
    const account = await db.leaveBalanceAccount.create({ data: { userId: local.id, leaveTypeId: type.id,
      periodStart: `${year}-01-01`, periodEnd: `${year}-12-31` } });
    await withSerializable((tx) => postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity: 12,
      effectiveDate: `${year}-01-01`, createdById: f.actor.id, sourceKey: `${RUN}-${seq}-balance` }));
    const team = await db.team.create({ data: { organizationId: f.organizationId, name: 'Équipe conservée' } });
    const membership = await db.teamMembership.create({ data: { userId: local.id, teamId: team.id } });
    const role = await db.aclRole.create({ data: { organizationId: f.organizationId, name: 'Personnel', permissions: ['request.view.self', 'calendar.view.all'] } });
    const assignment = await db.userAclRole.create({ data: { userId: local.id, roleId: role.id } });
    const balancesBefore = await db.leaveBalanceTransaction.findMany({ where: { accountId: account.id } });
    expect((await loginWithPassword(email, PW)).ok).toBe(false); expect(jar.token).toBeUndefined();
    const preview = await migrateExistingDevIdentities(f.input);
    expect(preview.conflicts).toEqual([]); expect(preview.ready).toEqual([local.id]); expect(preview.applied).toBe(0);
    expect((await db.user.findUniqueOrThrow({ where: { id: local.id } })).identitySubjectId).toBeNull();
    const apply = await migrateExistingDevIdentities({ ...f.input, apply: true, expectedPreviewSha256: preview.previewSha256 });
    expect(apply.applied).toBe(1);
    expect(await db.leaveBalanceTransaction.findMany({ where: { accountId: account.id } })).toEqual(balancesBefore);
    expect(await db.teamMembership.findUnique({ where: { id: membership.id } })).toEqual(membership);
    expect(await db.userAclRole.findUnique({ where: { id: assignment.id } })).toEqual(assignment);
    expect(await db.identitySubject.count()).toBe(0);
    const result = await loginWithPassword(email, PW); expect(result).toMatchObject({ ok: true, user: { id: local.id } });
    expect(await getSessionUser()).toMatchObject({ id: local.id, organizationId: f.organizationId });
    expect(await db.user.count({ where: { organizationId: f.organizationId } })).toBe(2);
    const migrated = await db.user.findUniqueOrThrow({ where: { id: local.id } });
    expect(migrated.email).toBe(local.email); expect(migrated.passwordHash).toBeNull();
    const again = await migrateExistingDevIdentities(f.input);
    expect(again.alreadyLinked).toEqual([local.id]);
    expect((await migrateExistingDevIdentities({ ...f.input, apply: true, expectedPreviewSha256: again.previewSha256 })).applied).toBe(0);
    expect(await db.auditEvent.count({ where: { organizationId: f.organizationId, action: 'identity.dev_copy_bound' } })).toBe(1);
  });
  it('refuse le fichier modifié avec le reçu original, avant toute écriture', async ({ skip }) => {
    if (!host) { skip(NO_CREATEDB); return; } const f = await fixture();
    await expect(migrateExistingDevIdentities({ ...f.input, contents: f.input.contents + ' ' })).rejects.toMatchObject({ code: 'identity_mapping_digest' });
    expect((await db.user.findUniqueOrThrow({ where: { id: f.users[0].local.id } })).identitySubjectId).toBeNull();
  });
  it('refuse les tenants divergents et une date de provenance différente', async ({ skip }) => {
    if (!host) { skip(NO_CREATEDB); return; } const f = await fixture();
    await expect(migrateExistingDevIdentities({ ...f.input, organizationId: 'other' })).rejects.toMatchObject({ code: 'identity_mapping_tenant' });
    await db.user.update({ where: { id: f.users[0].local.id }, data: { createdAt: new Date('2000-01-01T00:00:00Z') } });
    expect((await migrateExistingDevIdentities(f.input)).conflicts).toEqual([{ userId: f.users[0].local.id, reason: 'provenance_absente' }]);
  });
  it('refuse un ID réutilisé pour une autre fiche même si le nom et le courriel sont plausibles', async ({ skip }) => {
    if (!host) { skip(NO_CREATEDB); return; } const f = await fixture(); const local = f.users[0].local;
    await db.user.delete({ where: { id: local.id } });
    await db.user.create({ data: { id: local.id, organizationId: f.organizationId, email: local.email, firstName: 'Personne', lastName: 'Anonyme', createdAt: new Date('2000-01-01T00:00:00Z') } });
    expect((await migrateExistingDevIdentities(f.input)).conflicts[0]?.reason).toBe('provenance_absente');
  });
  it('un reset de l’autorité après aperçu bloque le lot entier', async ({ skip }) => {
    if (!host) { skip(NO_CREATEDB); return; } const f = await fixture(2);
    const preview = await migrateExistingDevIdentities(f.input);
    await setPasswordSubject(f.users[1].subject.id, { password: 'Nouveau!Principal42' }, host.client);
    await expect(migrateExistingDevIdentities({ ...f.input, apply: true, expectedPreviewSha256: preview.previewSha256 })).rejects.toMatchObject({ code: 'identity_mapping_conflicts' });
    expect(await db.user.count({ where: { organizationId: f.organizationId, identitySource: 'shared' } })).toBe(0);
  });
  it('relit le rôle historique et les ACL au moment de l’application', async ({ skip }) => {
    if (!host) { skip(NO_CREATEDB); return; } const f = await fixture(); const local = f.users[0].local;
    const preview = await migrateExistingDevIdentities(f.input);
    await db.aclRole.create({ data: { organizationId: f.organizationId, name: 'ACL configurées', permissions: [] } });
    await db.user.update({ where: { id: local.id }, data: { role: 'ADMIN' } });
    expect((await migrateExistingDevIdentities(f.input)).conflicts[0]?.reason).toBe('compte_privilegie');
    await db.user.update({ where: { id: local.id }, data: { role: 'EMPLOYEE' } });
    await db.userPermissionOverride.create({ data: { userId: local.id, permission: 'request.approve.any', effect: 'ALLOW' } });
    await expect(migrateExistingDevIdentities({ ...f.input, apply: true, expectedPreviewSha256: preview.previewSha256 })).rejects.toMatchObject({ code: 'identity_mapping_conflicts' });
  });
  it('refuse une identité prise par une autre ligne après l’aperçu', async ({ skip }) => {
    if (!host) { skip(NO_CREATEDB); return; } const f = await fixture();
    const preview = await migrateExistingDevIdentities(f.input);
    await db.user.create({ data: { organizationId: f.organizationId, email: `${RUN}-holder-${seq}@example.test`, firstName: 'Autre', lastName: 'Fiche', identitySource: 'shared', identitySubjectId: f.users[0].subject.id } });
    await expect(migrateExistingDevIdentities({ ...f.input, apply: true, expectedPreviewSha256: preview.previewSha256 })).rejects.toMatchObject({ code: 'identity_mapping_conflicts' });
    expect((await db.user.findUniqueOrThrow({ where: { id: f.users[0].local.id } })).identitySubjectId).toBeNull();
  });
  it('refuse une application sans aperçu à jour et un admin local déclassé', async ({ skip }) => {
    if (!host) { skip(NO_CREATEDB); return; } const f = await fixture();
    await expect(migrateExistingDevIdentities({ ...f.input, apply: true })).rejects.toMatchObject({ code: 'identity_mapping_stale' });
    const preview = await migrateExistingDevIdentities(f.input);
    await db.user.update({ where: { id: f.users[0].local.id }, data: { displayName: 'Changement concurrent' } });
    await expect(migrateExistingDevIdentities({ ...f.input, apply: true, expectedPreviewSha256: preview.previewSha256 })).rejects.toMatchObject({ code: 'identity_mapping_stale' });
    await db.user.update({ where: { id: f.actor.id }, data: { isSuperAdmin: false } });
    await expect(migrateExistingDevIdentities(f.input)).rejects.toMatchObject({ code: 'forbidden' });
  });
  it('une panne d’autorité ne crée aucune liaison', async ({ skip }) => {
    if (!host) { skip(NO_CREATEDB); return; } const f = await fixture(); transport!.offline();
    await expect(migrateExistingDevIdentities(f.input)).rejects.toThrow();
    expect((await db.user.findUniqueOrThrow({ where: { id: f.users[0].local.id } })).identitySubjectId).toBeNull();
  });
  it('préparation révoque seulement credentials/sessions ordinaires du tenant, sans effacer métier', async ({ skip }) => {
    if (!host) { skip(NO_CREATEDB); return; } const f = await fixture();
    const preview = await migrateExistingDevIdentities(f.input);
    await migrateExistingDevIdentities({ ...f.input, apply: true, expectedPreviewSha256: preview.previewSha256 });
    const orphan = await db.user.create({ data: { organizationId: f.organizationId, email: `${RUN}-unmapped-${seq}@dev.invalid`, firstName: 'Conservé', lastName: 'Sans liaison', passwordHash: 'hash-local-obsolete' } });
    const otherOrg = await db.organization.create({ data: { slug: `${RUN}-other-${seq}`, name: 'Autre tenant' } });
    const other = await db.user.create({ data: { organizationId: otherOrg.id, email: `${RUN}-outside-${seq}@dev.invalid`, firstName: 'Autre', lastName: 'Tenant', passwordHash: 'hash-autre-tenant' } });
    expect((await loginWithPassword(f.users[0].email, PW)).ok).toBe(true);
    const beforeAdmin = await db.user.findUniqueOrThrow({ where: { id: f.actor.id } });
    const report = await prepareDevIdentityCredentials(f.input);
    expect(report.retiredHashes).toBe(1); expect(report.revokedSessions).toBe(1);
    expect(report.receipt).toContain('preparation=identity-preserving-data-v1\ncompleted=1\n');
    expect(report.receipt).toContain(`organization=${f.organizationId}\n`);
    expect(report.receipt).toContain(`digest=${f.receipt.sha256}\n`);
    expect(report.receipt).not.toContain('anonymized');
    expect(await db.user.findUniqueOrThrow({ where: { id: f.actor.id } })).toEqual(beforeAdmin);
    expect(await db.user.findUniqueOrThrow({ where: { id: orphan.id } })).toMatchObject({ firstName: 'Conservé', lastName: 'Sans liaison', passwordHash: null, identitySubjectId: null });
    expect((await db.user.findUniqueOrThrow({ where: { id: other.id } })).passwordHash).toBe('hash-autre-tenant');
    expect(await getSessionUser()).toBeNull();
    expect((await loginWithPassword(f.users[0].email, PW))).toMatchObject({ ok: true, user: { id: f.users[0].local.id } });
    expect((await prepareDevIdentityCredentials(f.input)).retiredHashes).toBe(0);
  });
  it('préparation refuse les liaisons inachevées et tout magasin DEV non vide', async ({ skip }) => {
    if (!host) { skip(NO_CREATEDB); return; } const f = await fixture();
    await expect(prepareDevIdentityCredentials(f.input)).rejects.toMatchObject({ code: 'identity_preparation_unfinished' });
    const preview = await migrateExistingDevIdentities(f.input);
    await migrateExistingDevIdentities({ ...f.input, apply: true, expectedPreviewSha256: preview.previewSha256 });
    const subject = await createSubject({ email: `${RUN}-unexpected-${seq}@example.test`, password: PW });
    if (subject.kind !== 'created') throw new Error('fixture');
    try { await expect(prepareDevIdentityCredentials(f.input)).rejects.toMatchObject({ code: 'identity_preparation_store' }); }
    finally { await db.identitySubject.delete({ where: { id: subject.subject.id } }); }
  });
  it('deux applications concurrentes ne peuvent créer qu’une seule liaison auditée', async ({ skip }) => {
    if (!host) { skip(NO_CREATEDB); return; } const f = await fixture();
    const preview = await migrateExistingDevIdentities(f.input);
    const apply = { ...f.input, apply: true, expectedPreviewSha256: preview.previewSha256 };
    const results = await Promise.allSettled([migrateExistingDevIdentities(apply), migrateExistingDevIdentities(apply)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(await db.auditEvent.count({ where: { organizationId: f.organizationId, action: 'identity.dev_copy_bound' } })).toBe(1);
  });
  it('DEV ne peut pas fabriquer un export d’hôte via le service opérateur', async ({ skip }) => {
    if (!host) { skip(NO_CREATEDB); return; } const f = await fixture();
    await expect(exportDevIdentityMapping({ actorId: f.actor.id, organizationId: f.organizationId, userIds: [f.users[0].local.id] }))
      .rejects.toMatchObject({ code: 'identity_export_host' });
  });

  it('CLI réelle : export hôte, aperçu, application et reçu privé après préparation', async ({ skip }) => {
    if (!host) { skip(NO_CREATEDB); return; } const f = await fixture();
    const directory = mkdtempSync(path.join(tmpdir(), 'tempo-identity-mapping-'));
    const selection = path.join(directory, 'selection.json'), manifest = path.join(directory, 'manifest.json'), receipt = path.join(directory, 'prepared.stamp');
    writeFileSync(selection, JSON.stringify(f.users.map((u) => u.local.id)), { mode: 0o600 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const cli = async (argv: string[], hostClient?: typeof db) => {
      const before = log.mock.calls.length;
      await runIdentityDevMigrationCli(argv, hostClient);
      return JSON.parse(String(log.mock.calls[before]?.[0]));
    };
    try {
      const undoHost = configureSharedHost(READ, WRITE); process.env.TEMPO_ENV = 'prod';
      let exported;
      try { exported = await cli(['export', '--actor', f.hostActor.id, '--organization', f.organizationId, '--users', selection, '--output', manifest], host.client); }
      finally { undoHost(); process.env.TEMPO_ENV = 'dev'; }
      expect(exported.exported).toBe(true); expect(statSync(manifest).mode & 0o777).toBe(0o600);
      const common = ['--actor', f.actor.id, '--organization', f.organizationId, '--input', manifest, '--host-sha256', exported.hostSha256];
      const preview = await cli(['preview', ...common]);
      expect(preview.conflicts).toEqual([]);
      expect((await cli(['apply', ...common, '--preview-sha256', preview.previewSha256])).applied).toBe(1);
      expect((await cli(['prepare', ...common, '--output', receipt])).prepared).toBe(true);
      const content = readFileSync(receipt, 'utf8');
      expect(statSync(receipt).mode & 0o777).toBe(0o600);
      expect(content).toContain(`digest=${exported.hostSha256}\n`);
      expect(content).toContain(`organization=${f.organizationId}\n`);
      if (process.env.TEMPO_IDENTITY_TEST_RECEIPT_OUTPUT) {
        writeFileSync(process.env.TEMPO_IDENTITY_TEST_RECEIPT_OUTPUT, content, { mode: 0o600 });
      }
      expect(await loginWithPassword(f.users[0].email, PW)).toMatchObject({ ok: true, user: { id: f.users[0].local.id } });
    } finally { log.mockRestore(); rmSync(directory, { recursive: true, force: true }); }
  });

});
