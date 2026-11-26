import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { PrismaClient } from '@/generated/prisma/client';
import { SerializedPrismaPg } from '@/server/prisma-pg';
import { hashPassword, verifyPassword } from '@/server/auth-password';
import { createDisposableStore, installAuthorityTransport, useSharedClient, type DisposableStore } from '../helpers/identity-sandbox';
import { inspectEnvironmentReset, prepareEnvironmentReset, cancelEnvironmentReset, getEnvironmentResetStatus,
  validateEnvironmentResetExecution, executeEnvironmentReset, completeEnvironmentReset, RESET_CLASSIFIED_TABLES } from '@/server/services/environment-reset';
import { initializeTenantConfiguration, initializeTenantAdminRoles } from '@/server/services/initialize-tenant';
import { postTransaction } from '@/server/services/balances';
import { withSerializable } from '@/server/services/transactions';
import { resetSecondConfirmation, type VerifiedResetBackup, type ResetActor, type ResetExecutionInput } from '@/server/domain/environment-reset';
import * as resetDomain from '@/server/domain/environment-reset';
import { FIRST_RUN_SETUP_ID } from '@/server/domain/first-run-setup';
import { simulateRequest } from '@/server/services/leave-requests';
import { getSessionUser, loginWithPassword } from '@/server/auth';
import { createSubject, setPasswordSubject } from '@/server/identity/store';

const jar = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => jar.token ? { value: jar.token } : undefined, set: (_name: string, token: string) => { jar.token = token; }, delete: () => { jar.token = undefined; } }),
  headers: async () => ({ get: () => null }),
}));
vi.mock('next/server', () => ({ after: (fn: () => unknown) => { void fn(); } }));
const injected = vi.hoisted(() => ({ client: null as PrismaClient | null }));
vi.mock('@/server/db', () => ({ db: new Proxy({}, { get(_target, key) {
  if (!injected.client) throw new Error('Fixture privée absente');
  const value = Reflect.get(injected.client, key, injected.client);
  return typeof value === 'function' ? value.bind(injected.client) : value;
} }) }));
const realTargetParser = resetDomain.resetUrlTarget;
const originalUrl = process.env.DATABASE_URL;
const source = process.env.TEMPO_RESET_TEST_OPERATOR_URL || originalUrl;
const PW = 'Reset!SyntheticProof2026';
let store: DisposableStore, app: PrismaClient, admin: pg.Client, actor: ResetActor, role: string;
let saved: Record<string, string | undefined>;
const envKeys = ['DATABASE_URL','TEMPO_ENV','TEMPO_RESET_ENABLED','TEMPO_RESET_RELEASE','TEMPO_IDENTITY_AUTHORITY','TEMPO_IDENTITY_AUTHORITY_HOST','TEMPO_IDENTITY_AUTHORITY_URL','TEMPO_DEV_ADMIN_LOGIN','TEMPO_DEV_ADMIN_PASSWORD','TEMPO_DEV_ADMIN_ORG'] as const;
// Deux scénarios créent et migrent une SECONDE base fixture dans leur corps (et non
// dans beforeEach) : leur budget couvre des migrations SQL réelles sur le VPS.
// Budget borné par test, jamais un timeout global, et aucune assertion retirée.
const SECOND_FIXTURE_TIMEOUT_MS = 180_000;

beforeEach(async () => {
  if (!source) throw new Error('Tests reset critiques exigent TEMPO_RESET_TEST_OPERATOR_URL loopback *_test et rôle opérateur SU.');
  jar.token = undefined;
  saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const u = new URL(source);
  if (!['127.0.0.1','localhost','[::1]'].includes(u.hostname) || !u.pathname.endsWith('_test')) throw new Error('Fixture reset hors loopback *_test refusée.');
  u.pathname = '/postgres'; admin = new pg.Client({ connectionString: u.toString() }); await admin.connect();
  const { rows: [priv] } = await admin.query('SELECT rolsuper FROM pg_roles WHERE rolname=current_user');
  if (!priv?.rolsuper) throw new Error('Rôle opérateur SU requis : aucune preuve critique ne peut être ignorée.');
  role = `tempo_reset_app_${randomBytes(8).toString('hex')}`;
  await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${randomBytes(24).toString('hex')}'`);
  // Le mot de passe synthétique de cette seule fixture reste local au processus.
  const pass = randomBytes(24).toString('hex'); await admin.query(`ALTER ROLE "${role}" PASSWORD '${pass}'`);
  const created = await createDisposableStore(source, 'tempo_reset_core');
  if (!created) throw new Error('Création fixture reset impossible'); store = created;
  await admin.query(`ALTER DATABASE "${store.databaseName}" OWNER TO "${role}"`);
  const tables = await store.client.$queryRaw<Array<{ name: string }>>`SELECT tablename AS name FROM pg_tables WHERE schemaname='public'`;
  for (const { name } of tables) await store.client.$executeRawUnsafe(`ALTER TABLE public."${name}" OWNER TO "${role}"`);
  const functions = await store.client.$queryRaw<Array<{ signature: string }>>`SELECT p.oid::regprocedure::text AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'`;
  for (const { signature } of functions) await store.client.$executeRawUnsafe(`ALTER FUNCTION ${signature} OWNER TO "${role}"`);
  const url = new URL(store.url); url.username = role; url.password = pass;
  process.env.DATABASE_URL = url.toString(); process.env.TEMPO_ENV = 'dev'; process.env.TEMPO_RESET_ENABLED = '1'; process.env.TEMPO_RESET_RELEASE = 'a'.repeat(40);
  process.env.TEMPO_IDENTITY_AUTHORITY = 'local'; delete process.env.TEMPO_IDENTITY_AUTHORITY_HOST; delete process.env.TEMPO_IDENTITY_AUTHORITY_URL;
  app = new PrismaClient({ adapter: new SerializedPrismaPg({ connectionString: url.toString() }) }); injected.client = app;
  const org = await app.organization.create({ data: { name: 'Organisation privée', slug: role } });
  const defaults = await app.$transaction((tx) => initializeTenantConfiguration(tx, org.id, new Date().getFullYear()));
  const user = await app.user.create({ data: { organizationId: org.id, email: `${role}@example.test`, firstName: 'Admin', lastName: 'Conservé', isSuperAdmin: true, passwordHash: await hashPassword(PW), ...defaults } });
  actor = { id: user.id, organizationId: org.id };
  await app.$transaction((tx) => initializeTenantAdminRoles(tx, org.id, user.id));
}, 300_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.$disconnect(); injected.client = null;
  await store?.close();
  if (role && admin) await admin.query(`DROP ROLE IF EXISTS "${role}"`);
  await admin?.end();
  if (saved) for (const key of envKeys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
});
async function prepare() {
  const inspect = await inspectEnvironmentReset({ actor });
  return prepareEnvironmentReset({ actor, password: PW, confirmation: inspect.firstConfirmation, expectedPlanDigest: inspect.planDigest });
}
function input(request: Awaited<ReturnType<typeof prepare>>): ResetExecutionInput {
  return { requestId: request.requestId, nonce: request.nonce, confirmation: resetSecondConfirmation(request.target) };
}
async function execution(request: Awaited<ReturnType<typeof prepare>>) {
  const requestInput = input(request);
  const op = await validateEnvironmentResetExecution(requestInput, store.client);
  const now = Date.now();
  // Reçu synthétique exclusivement pour isoler le noyau SQL ; les preuves de
  // dump/restauration réelle appartiennent à la suite CLI distincte.
  const verifiedBackup: VerifiedResetBackup = { operationId: op.requestId, requestId: op.requestId, environment: op.target.environment, database: op.target.databaseName,
    databaseOid: op.target.databaseOid, organizationId: op.organizationId, actorId: op.actorId, release: op.release, schemaDigest: op.schemaDigest, planDigest: op.planDigest,
    databaseDumpSha256: 'b'.repeat(64), uploadsSha256: 'c'.repeat(64), restoreReceiptSha256: 'd'.repeat(64), verifiedAt: new Date(now).toISOString(), retentionUntil: new Date(now+91*86400_000).toISOString() };
  await app.$disconnect(); await admin.query(`ALTER DATABASE "${store.databaseName}" CONNECTION LIMIT 0`);
  return { ...requestInput, verifiedBackup };
}

async function reconnectAdmin(login: string) {
  // Réouverture limitée à cette fixture privée, après finalisation contrôlée.
  await admin.query(`ALTER DATABASE "${store.databaseName}" CONNECTION LIMIT -1`);
  injected.client = app;
  expect(await loginWithPassword(login, PW)).toMatchObject({ ok: true, user: { id: actor.id } });
  expect(await getSessionUser()).toMatchObject({ id: actor.id, organizationId: actor.organizationId, isSuperAdmin: true });
  expect(await app.session.count()).toBe(1);
}

describe('reset atomique opérateur sur base privée et vrai rôle runtime non-SU', () => {
  it('classe chaque table d’une base tout juste migrée : une table nouvelle et non classée est nommée ici', async () => {
    // La fixture sort de `prisma migrate deploy` : son schéma est celui d'une installation neuve.
    const tables = (await store.client.$queryRaw<Array<{ name: string }>>`SELECT tablename AS name FROM pg_tables WHERE schemaname='public' ORDER BY tablename`).map((row) => row.name);
    expect({ nonClassees: tables.filter((name) => !RESET_CLASSIFIED_TABLES.includes(name)), absentes: RESET_CLASSIFIED_TABLES.filter((name) => !tables.includes(name)) })
      .toEqual({ nonClassees: [], absentes: [] });
    expect(tables).toEqual(RESET_CLASSIFIED_TABLES); // même ordre que l'inventaire
  });
  it('exige un TEMPO_ENV explicite pour la préparation de reset', async () => {
    for (const value of [undefined, '', '   ', 'unknown']) {
      if (value === undefined) delete process.env.TEMPO_ENV; else process.env.TEMPO_ENV = value;
      await expect(inspectEnvironmentReset({ actor })).rejects.toMatchObject({ code: 'reset_target' });
      expect(await app.environmentResetRequest.count()).toBe(0);
    }
  });
  it('refuse runtime propriétaire et GUC publiques, conserve journal immuable', async () => {
    const request = await prepare();
    expect(await app.$queryRaw`SELECT has_function_privilege(current_user,'public.tempo_reset_operator()','EXECUTE') AS operator, has_function_privilege(current_user,'public.tempo_consume_reset(text,text,jsonb)','EXECUTE') AS consume`).toEqual([{ operator: false, consume: false }]);
    await expect(validateEnvironmentResetExecution(input(request), app)).rejects.toMatchObject({ code: 'reset_operator' });
    await expect(app.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL tempo.dev_purge='1'"); await tx.$executeRawUnsafe("SET LOCAL tempo.prod_reset='1'"); await tx.$executeRawUnsafe("SET LOCAL tempo.test_cleanup='1'");
      await tx.$executeRawUnsafe('TRUNCATE TABLE "LeaveBalanceTransaction"');
    })).rejects.toThrow('Grand livre');
    await expect(app.$executeRaw`SELECT public.tempo_consume_reset(${request.requestId},${'0'.repeat(64)},'{}'::jsonb)` ).rejects.toThrow();
    await expect(app.environmentResetRequest.update({ where: { id: request.requestId }, data: { status: 'database_reset_uploads_pending', consumedTx: '1', consumedBy: role } })).rejects.toThrow();
    await expect(app.$executeRawUnsafe('TRUNCATE TABLE "EnvironmentResetRequest"')).rejects.toThrow('Journal');
    expect(await app.user.count()).toBe(1);
  });
  it('purge le ledger, comptes et recharges ; reconstruit calendrier, rythme et rôles ; nonce unique', async () => {
    const other = await app.user.create({ data: { organizationId: actor.organizationId, email: 'other@example.test', firstName: 'Autre', lastName: 'Compte' } });
    const type = await app.leaveType.findFirstOrThrow({ where: { organizationId: actor.organizationId, code: 'CP' } });
    const account = await app.leaveBalanceAccount.create({ data: { userId: other.id, leaveTypeId: type.id, periodStart: '2026-01-01', periodEnd: '2026-12-31' } });
    await withSerializable((tx) => postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity: 7, effectiveDate: '2026-01-01', createdById: actor.id, sourceKey: role }));
    const program = await app.rechargeProgram.create({ data: { organizationId: actor.organizationId, name: 'Programme à purger', leaveTypeId: type.id, cadence: 'ONCE', firstDate: '2026-01-01', quantity: 1, scope: 'ALL_ACTIVE', status: 'ACTIVE' } });
    await app.rechargeRun.create({ data: { programId: program.id, organizationId: actor.organizationId, occurrenceDate: '2026-01-01', programVersion: 1, quantity: 1, status: 'COMPLETED' } });
    await app.session.createMany({ data: [actor.id,other.id].map((userId) => ({ id: randomBytes(32).toString('hex'), userId, expiresAt: new Date(Date.now()+3600_000) })) });
    expect(await app.session.count()).toBe(2);
    // Porte de première installation refermée, comme dans une copie de PROD : purgée avec le reste.
    await app.firstRunSetup.create({ data: { id: FIRST_RUN_SETUP_ID, codeHash: 'e'.repeat(64), organizationSlug: 'copie-prod', completedAt: new Date() } });
    const request = await prepare(), exec = await execution(request);
    expect((await executeEnvironmentReset(exec, store.client)).status).toBe('database_reset_uploads_pending');
    expect(await store.client.user.count()).toBe(1);
    expect(await store.client.leaveBalanceTransaction.count()).toBe(0);
    expect(await store.client.session.count()).toBe(0);
    expect(await store.client.rechargeProgram.count()).toBe(0); expect(await store.client.rechargeRun.count()).toBe(0);
    expect(await store.client.firstRunSetup.count()).toBe(0);
    const kept = await store.client.user.findUniqueOrThrow({ where: { id: actor.id } });
    expect(kept.siteId).not.toBeNull(); expect(kept.workScheduleId).not.toBeNull(); expect(kept.isSuperAdmin).toBe(true);
    expect(await store.client.holiday.count()).toBeGreaterThanOrEqual(20);
    expect(await store.client.userAclRole.count()).toBe(2);
    expect((await completeEnvironmentReset({ requestId: request.requestId, restoreReceiptSha256: exec.verifiedBackup.restoreReceiptSha256 }, store.client)).status).toBe('completed');
    await expect(executeEnvironmentReset(exec, store.client)).rejects.toMatchObject({ code: 'reset_state' });
    expect(await verifyPassword(PW, kept.passwordHash!)).toBe(true);
    injected.client = store.client; // lecture réelle après arrêt du rôle runtime.
    const noBalanceType = await store.client.leaveType.findFirstOrThrow({ where: { code: 'CSS' } });
    const year = new Date().getFullYear()+1;
    const preview = await simulateRequest(kept, { leaveTypeId: noBalanceType.id, startDate: `${year}-01-04`, endDate: `${year}-01-08`, startPart: 'FULL', endPart: 'FULL' });
    expect(preview.duration.chargedDays).toBeGreaterThan(0);
    expect(preview.balance).toBeNull();
    await reconnectAdmin(kept.email);
  });
  it('annule une demande perdue lors de préparation suivante, refuse nonce/confirmation/tenant/plan', async () => {
    const first = await prepare(), second = await prepare();
    expect((await getEnvironmentResetStatus({ actor, requestId: first.requestId })).status).toBe('cancelled');
    await expect(validateEnvironmentResetExecution({ ...input(second), nonce: 'z'.repeat(43) }, store.client)).rejects.toMatchObject({ code: 'reset_nonce' });
    await expect(validateEnvironmentResetExecution({ ...input(second), confirmation: 'prod:other' }, store.client)).rejects.toMatchObject({ code: 'reset_confirmation' });
    await app.organization.create({ data: { name: 'Autre', slug: 'other' } });
    await expect(validateEnvironmentResetExecution(input(second), store.client)).rejects.toMatchObject({ code: 'reset_multitenant' });
    await cancelEnvironmentReset({ actor, requestId: second.requestId });
    expect((await getEnvironmentResetStatus({ actor, requestId: second.requestId })).status).toBe('cancelled');
  });
  it('refuse table inconnue et preuve changée ; conserve les refus de mot de passe', async () => {
    const view = await inspectEnvironmentReset({ actor });
    await expect(prepareEnvironmentReset({ actor, password: 'wrong', confirmation: view.firstConfirmation, expectedPlanDigest: view.planDigest })).rejects.toMatchObject({ code: 'reset_password' });
    expect(await app.auditEvent.count({ where: { action: 'environment.reset_refused' } })).toBe(1);
    const request = await prepare();
    await app.user.update({ where: { id: actor.id }, data: { passwordHash: await hashPassword('Different!Proof2026') } });
    await expect(validateEnvironmentResetExecution(input(request), store.client)).rejects.toMatchObject({ code: 'reset_stale_plan' });
    await app.$executeRawUnsafe('CREATE TABLE public."UnknownResetFixture" (id text)');
    await expect(inspectEnvironmentReset({ actor })).rejects.toMatchObject({ code: 'reset_inventory' });
  });
  it('reset hôte retire les sujets orphelins et révoque la version admin sans changer son mot de passe', async () => {
    // Injection de cible EXCLUSIVEMENT dans ce test : le vrai parseur vérifie
    // d'abord la fixture loopback *_test ; moteur/SQL/identité restent réels.
    vi.spyOn(resetDomain, 'resetUrlTarget').mockImplementation((url, environment) => {
      expect(environment).toBe('prod');
      return { ...realTargetParser(url, 'dev'), environment: 'prod' };
    });
    process.env.TEMPO_ENV = 'prod';
    process.env.TEMPO_IDENTITY_AUTHORITY = 'shared'; process.env.TEMPO_IDENTITY_AUTHORITY_HOST = '1';
    const user = await app.user.findUniqueOrThrow({ where: { id: actor.id } });
    const subject = await createSubject({ email: user.email, password: PW }, app);
    if (subject.kind !== 'created') throw new Error('Fixture sujet');
    await createSubject({ email: 'orphan@example.test', password: PW }, app);
    await app.user.update({ where: { id: actor.id }, data: { identitySource: 'shared', identitySubjectId: subject.subject.id, passwordHash: null } });
    const before = await app.identitySubject.findUniqueOrThrow({ where: { id: subject.subject.id } });
    const dev = await createDisposableStore(source!, 'tempo_reset_old_dev_session');
    if (!dev) throw new Error('Fixture client DEV critique manquante');
    try {
      const devOrg = await dev.client.organization.create({ data: { name: 'Métier DEV conservé', slug: role } });
      const devUser = await dev.client.user.create({ data: { organizationId: devOrg.id, email: user.email, firstName: 'Métier', lastName: 'DEV conservé', identitySource: 'shared', identitySubjectId: before.id } });
      const oldToken = randomBytes(32).toString('base64url');
      await dev.client.session.create({ data: { id: resetDomain.resetDigest(oldToken), userId: devUser.id, subjectVersion: before.version, expiresAt: new Date(Date.now()+3600_000) } });
      const request = await prepare(), exec = await execution(request);
      await executeEnvironmentReset(exec, store.client);
      expect(await store.client.identitySubject.count()).toBe(1);
      const after = await store.client.identitySubject.findUniqueOrThrow({ where: { id: before.id } });
      expect(after.passwordHash).toBe(before.passwordHash); expect(after.version).toBe(before.version+1);
      await completeEnvironmentReset({ requestId: request.requestId, restoreReceiptSha256: exec.verifiedBackup.restoreReceiptSha256 }, store.client);
      await reconnectAdmin(user.email);
      expect((await app.session.findFirstOrThrow()).subjectVersion).toBe(after.version);
      const transport = installAuthorityTransport(store.client, { read: 'host-reset-read', write: 'host-reset-write' });
      const restore = useSharedClient('host-reset-read');
      try {
        process.env.TEMPO_ENV = 'dev'; injected.client = dev.client; jar.token = oldToken;
        expect(await getSessionUser()).toBeNull();
        expect(await dev.client.session.count()).toBe(0);
        expect(await dev.client.user.findUniqueOrThrow({ where: { id: devUser.id } })).toEqual(devUser);
        expect(await dev.client.organization.findUniqueOrThrow({ where: { id: devOrg.id } })).toEqual(devOrg);
      } finally { restore(); transport.restore(); }
    } finally { await dev.close(); }
  }, SECOND_FIXTURE_TIMEOUT_MS);
  it('rollback de la purge et de la consommation si le bootstrap échoue', async () => {
    const request = await prepare();
    // La panne contrôlée ne modifie pas la classification ni les données du plan.
    await store.client.$executeRawUnsafe(`CREATE FUNCTION public.fixture_reset_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'bootstrap fixture failure'; END $$`);
    await store.client.$executeRawUnsafe('CREATE TRIGGER fixture_reset_failure BEFORE INSERT ON "HolidayCalendar" FOR EACH ROW EXECUTE FUNCTION public.fixture_reset_failure()');
    const exec = await execution(request);
    await expect(executeEnvironmentReset(exec, store.client)).rejects.toThrow('bootstrap fixture failure');
    expect((await store.client.environmentResetRequest.findUniqueOrThrow({ where: { id: request.requestId } })).status).toBe('prepared');
    expect(await store.client.user.count()).toBe(1);
    expect(await store.client.holidayCalendar.count()).toBe(1);
  });
  it.each(['disabled','demoted','deleted'] as const)('refuse acteur %s après préparation', async (change) => {
    const request = await prepare();
    await app.user.update({ where: { id: actor.id }, data: change === 'disabled' ? { status: 'DISABLED' } : change === 'demoted' ? { isSuperAdmin: false } : { deletedAt: new Date() } });
    await expect(validateEnvironmentResetExecution(input(request), store.client)).rejects.toMatchObject({ code: 'forbidden' });
    expect((await app.environmentResetRequest.findUniqueOrThrow({ where: { id: request.requestId } })).status).toBe('prepared');
  });
  it('refuse l’expiration exacte et le futur sans consommer une autorisation', async () => {
    const request = await prepare();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(request.expiresAt));
    expect((await getEnvironmentResetStatus({ actor, requestId: request.requestId })).status).toBe('expired');
    await expect(validateEnvironmentResetExecution(input(request), store.client)).rejects.toMatchObject({ code: 'reset_state' });
    now.mockReturnValue(Date.parse(request.expiresAt)-16*60_000);
    await expect(validateEnvironmentResetExecution(input(request), store.client)).rejects.toMatchObject({ code: 'reset_state' });
  });
  it('refuse un reçu d’autre opération ou base ; une seule purge concurrente réussit', async () => {
    const request = await prepare(), exec = await execution(request);
    for (const changed of [{ requestId: 'foreign-operation' }, { database: 'tempo_prod' }, { databaseOid: '0' }, { schemaDigest: '0'.repeat(64) }]) {
      await expect(executeEnvironmentReset({ ...exec, verifiedBackup: { ...exec.verifiedBackup, ...changed } }, store.client)).rejects.toMatchObject({ code: 'reset_backup' });
    }
    expect((await store.client.environmentResetRequest.findUniqueOrThrow({ where: { id: request.requestId } })).status).toBe('prepared');
    const results = await Promise.allSettled([executeEnvironmentReset(exec, store.client), executeEnvironmentReset(exec, store.client)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(await store.client.auditEvent.count({ where: { action: 'environment.reset_committed' } })).toBe(1);
  });
  it('DEV partagé : révocation entre preuve et consommation refuse ; succès ultérieur ne mute jamais l’hôte', async () => {
    const host = await createDisposableStore(source!, 'tempo_reset_authority');
    if (!host) throw new Error('Fixture autorité critique manquante');
    const transport = installAuthorityTransport(host.client, { read: 'reset-read-fixture', write: 'reset-write-fixture' });
    const restore = useSharedClient('reset-read-fixture');
    try {
      const user = await app.user.findUniqueOrThrow({ where: { id: actor.id } });
      const created = await createSubject({ email: user.email, password: PW }, host.client);
      if (created.kind !== 'created') throw new Error('Fixture sujet');
      await createSubject({ email: 'host-unchanged@example.test', password: PW }, host.client);
      await app.user.update({ where: { id: actor.id }, data: { identitySource: 'shared', identitySubjectId: created.subject.id, passwordHash: null } });
      await app.session.create({ data: { id: randomBytes(32).toString('hex'), userId: actor.id, expiresAt: new Date(Date.now()+3600_000), subjectVersion: created.subject.version } });
      const first = await prepare();
      await setPasswordSubject(created.subject.id, { password: PW }, host.client);
      await expect(validateEnvironmentResetExecution(input(first), store.client)).rejects.toMatchObject({ code: 'reset_proof' });
      const request = await prepare();
      transport.offline();
      await expect(validateEnvironmentResetExecution(input(request), store.client)).rejects.toThrow();
      transport.online();
      const before = await host.client.identitySubject.findMany({ orderBy: { id: 'asc' } });
      const exec = await execution(request);
      await executeEnvironmentReset(exec, store.client);
      expect(await host.client.identitySubject.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
      expect(await store.client.identitySubject.count()).toBe(0);
      expect(await store.client.session.count()).toBe(0);
      expect(await store.client.user.findUniqueOrThrow({ where: { id: actor.id } })).toMatchObject({ identitySubjectId: created.subject.id, passwordHash: null, isSuperAdmin: true });
      await completeEnvironmentReset({ requestId: request.requestId, restoreReceiptSha256: exec.verifiedBackup.restoreReceiptSha256 }, store.client);
      await reconnectAdmin(user.email);
      expect(await host.client.identitySubject.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
    } finally { restore(); transport.restore(); await host.close(); }
  }, SECOND_FIXTURE_TIMEOUT_MS);

  it('admin DEV dédié : exige configuration fraîche, conserve ses identifiants sans appeler l’autorité', async () => {
    const restore = useSharedClient('unused-local-admin-fixture');
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No authority request allowed'));
    try {
      process.env.TEMPO_DEV_ADMIN_LOGIN = 'admin';
      process.env.TEMPO_DEV_ADMIN_ORG = actor.organizationId;
      process.env.TEMPO_DEV_ADMIN_PASSWORD = PW;
      await app.user.update({ where: { id: actor.id }, data: { email: 'admin', identitySource: 'dev-local' } });
      const request = await prepare();
      delete process.env.TEMPO_DEV_ADMIN_PASSWORD;
      await expect(validateEnvironmentResetExecution(input(request), store.client)).rejects.toMatchObject({ code: 'reset_proof' });
      process.env.TEMPO_DEV_ADMIN_PASSWORD = PW;
      process.env.TEMPO_DEV_ADMIN_ORG = 'wrong-tenant';
      await expect(validateEnvironmentResetExecution(input(request), store.client)).rejects.toMatchObject({ code: 'reset_proof' });
      process.env.TEMPO_DEV_ADMIN_ORG = actor.organizationId;
      const exec = await execution(request);
      await executeEnvironmentReset(exec, store.client);
      const kept = await store.client.user.findUniqueOrThrow({ where: { id: actor.id } });
      expect(kept).toMatchObject({ email: 'admin', identitySource: 'dev-local', identitySubjectId: null, isSuperAdmin: true });
      expect(await verifyPassword(PW, kept.passwordHash!)).toBe(true);
      expect(await store.client.identitySubject.count()).toBe(0);
      await completeEnvironmentReset({ requestId: request.requestId, restoreReceiptSha256: exec.verifiedBackup.restoreReceiptSha256 }, store.client);
      await reconnectAdmin('admin');
      expect(fetch).not.toHaveBeenCalled();
    } finally { restore(); }
  });
  it('la capacité SQL refuse elle-même une demande expirée avec fuseau serveur non UTC', async () => {
    const request = await prepare(), exec = await execution(request);
    const expiredId = randomBytes(16).toString('hex');
    await store.client.$executeRaw`INSERT INTO "EnvironmentResetRequest"
      (id,"actorId","organizationId",target,"planDigest","schemaDigest",release,"identityEffect","authProof","nonceHash","createdAt","expiresAt")
      SELECT ${expiredId},"actorId","organizationId",target,"planDigest","schemaDigest",release,"identityEffect","authProof","nonceHash",
        (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')-interval '16 minutes', (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')-interval '1 minute'
      FROM "EnvironmentResetRequest" WHERE id=${request.requestId}`;
    const receipt = JSON.stringify({ ...exec.verifiedBackup, operationId: expiredId, requestId: expiredId });
    await expect(store.client.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL TIME ZONE 'Europe/Paris'");
      await tx.$queryRaw`SELECT public.tempo_consume_reset(${expiredId},${resetDomain.resetDigest(request.nonce)},${receipt}::jsonb)::text`;
    })).rejects.toThrow('Capacité reset refusée');
    expect((await store.client.environmentResetRequest.findUniqueOrThrow({ where: { id: expiredId } })).status).toBe('prepared');
    expect(await store.client.user.count()).toBe(1);
  });

});
