import { randomBytes, randomUUID } from 'node:crypto';
import { db } from '@/server/db';
import type { Prisma, PrismaClient, User, EnvironmentResetRequest } from '@/generated/prisma/client';
import { verifyPassword } from '@/server/auth-password';
import { getIdentityAuthority, IdentityUnavailableError } from '@/server/identity/authority';
import { authenticateSubject } from '@/server/identity/store';
import { devAdminLogin, identityMode, isIdentityHost } from '@/server/identity/config';
import { currentRuntimeEnvironment } from '@/server/runtime-environment';
import { DEFAULT_DAILY_MESSAGES_ENABLED } from '@/server/domain/tenant-template';
import { initializeTenantConfiguration, initializeTenantAdminRoles } from './initialize-tenant';
import { todayISO, yearOf } from '@/lib/dates';
import { RESET_VALIDITY_SECONDS, resetDigest, resetFail, digestEquals, resetUrlTarget, resetConfirmToken,
  resetSecondConfirmation, assertResetBackup, assertResetProofFresh, type ResetActor, type ResetInspection, type ResetPhysicalTarget,
  type ResetOperation, type ResetExecutionInput, type VerifiedResetBackup, type ResetIdentityEffect, type ResetPhase } from '@/server/domain/environment-reset';

type Tx = Prisma.TransactionClient;
type Reader = Pick<Tx, '$queryRawUnsafe' | '$queryRaw' | 'user' | 'organization' | 'identitySubject' | 'environmentResetRequest' | 'auditEvent'>;
type AuthProof = { kind: 'local'; digest: string; source: string; login: string } | { kind: 'shared'; subjectId: string; version: number };
// Tables purgées (IdentitySubject : traitement propre à l'effet d'identité).
// FirstRunSetup, porte de la première installation, ne sert qu'à PROD : purgée
// comme le reste, elle ne laisse survivre ni porte armée ni empreinte de code ;
// la base reconstruite n'étant plus vierge, l'assistant reste fermé.
const BUSINESS_TABLES = ["AccountRequest", "AclRole", "ApprovalStep", "AttendanceCorrection", "AttendanceDayApproval", "AttendancePunch", "AuditEvent", "BalanceAdjustmentRequest", "CalendarSubscription", "CloseoutRun", "DailyMessage", "DailyMessageConfig", "Delegation", "DepartureOrder", "DepartureOrderEntry", "EmailOutbox", "FirstRunSetup", "Holiday", "HolidayCalendar", "IdentitySubject", "ImportJob", "ImportRowIssue", "JobRun", "LeaveBalanceAccount", "LeaveBalanceTransaction", "LeaveEntitlementCase", "LeaveHandover", "LeavePolicy", "LeaveRequest", "LeaveRequestEvent", "LeaveType", "Message", "Notification", "Organization", "OrganizationFeatureConfig", "RechargeProgram", "RechargeRun", "RetentionPolicy", "SchoolHolidayPeriod", "SensitivePeriod", "SensitivePeriodTeam", "Session", "ShiftHandover", "ShiftHandoverRead", "ShiftHandoverRevision", "ShiftSwapRequest", "Site", "Skill", "Team", "TeamAttendancePolicy", "TeamCycleAssignment", "TeamEvent", "TeamEventReminderOption", "TeamEventType", "TeamFeatureConfig", "TeamMembership", "TeamPlanningConfig", "TeamPlanningDraft", "TeamResponsibilityRequest", "TeamRotationApplication", "TeamRotationGroup", "TeamRotationGroupMember", "TeamRuleEditor", "TeamShift", "TimeClockBadge", "TimeClockDevice", "TrialRequest", "User", "UserAclRole", "UserPermissionOverride", "UserSkill", "UserSkillRevision", "WorkSchedule", "WorkScheduleDay"] as const;
const JOURNAL = 'EnvironmentResetRequest';
/** Classement complet du schéma public : tables purgées, journal conservé et
 *  migrations, dans l'ordre de pg_tables. Toute autre table bloque l'inventaire. */
export const RESET_CLASSIFIED_TABLES: readonly string[] = Object.freeze([...BUSINESS_TABLES, JOURNAL, '_prisma_migrations'].sort());
const quoted = (name: string) => `"public"."${name.replaceAll('"', '""')}"`;
const release = () => (process.env.TEMPO_RESET_RELEASE ?? '').trim();
const effect = (): ResetIdentityEffect => identityMode() === 'local' ? 'local' : isIdentityHost() ? 'host' : 'client';
const json = <T>(value: unknown): T => value as T;
const sameTarget = (a: ResetPhysicalTarget, b: ResetPhysicalTarget) => (Object.keys(a) as Array<keyof ResetPhysicalTarget>).length === 5 && ['environment','databaseName','databaseOid','serverAddress','serverPort'].every((key) => a[key as keyof ResetPhysicalTarget] === b[key as keyof ResetPhysicalTarget]);

async function actorRow(actor: ResetActor, client: Reader) {
  const user = await client.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId,
    isSuperAdmin: true, status: 'ACTIVE', deletedAt: null }, include: { organization: true } });
  if (!user) return resetFail('forbidden', 'Seul un super-administrateur actif de cette organisation peut préparer cette opération.', 403);
  return user;
}
async function physicalTarget(client: Reader): Promise<ResetPhysicalTarget> {
  const environment = (process.env.TEMPO_ENV ?? '').trim().toLowerCase();
  if (!['dev', 'staging', 'prod'].includes(environment)) return resetFail('reset_target', 'TEMPO_ENV explicite requis pour la remise à zéro.');
  const parsed = resetUrlTarget(process.env.DATABASE_URL ?? '', environment);
  const [row] = await client.$queryRaw<Array<{ databaseName: string; databaseOid: string; serverAddress: string; serverPort: number }>>`
    SELECT current_database() AS "databaseName", oid::text AS "databaseOid", coalesce(host(inet_server_addr()),'local') AS "serverAddress", inet_server_port() AS "serverPort"
    FROM pg_database WHERE datname=current_database()`;
  if (!row || row.databaseName !== parsed.databaseName || row.serverPort !== parsed.port || !['127.0.0.1', '::1'].includes(row.serverAddress.replace(/\/.*$/, ''))) return resetFail('reset_target', 'La connexion SQL ne correspond pas à la cible serveur.');
  return { ...row, environment: parsed.environment };
}
async function inventory(client: Reader) {
  const tables = await client.$queryRaw<Array<{ name: string }>>`SELECT tablename AS name FROM pg_tables WHERE schemaname='public' ORDER BY tablename`;
  if (JSON.stringify(tables.map((t) => t.name)) !== JSON.stringify(RESET_CLASSIFIED_TABLES)) return resetFail('reset_inventory', 'Une table non classifiée ou absente interdit la remise à zéro.');
  const migrations = await client.$queryRaw<Array<{ migration_name: string; checksum: string }>>`SELECT migration_name,checksum FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`;
  const columns = await client.$queryRaw`SELECT table_name,column_name,udt_name,is_nullable,column_default FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name,ordinal_position`;
  const schemaDigest = resetDigest(JSON.stringify({ migrations, columns }));
  const counts: Record<string, number> = {}, contents: Record<string, string> = {};
  for (const table of BUSINESS_TABLES) {
    const [row] = await client.$queryRawUnsafe<Array<{ count: bigint; digest: string }>>(`SELECT count(*) AS count, md5(coalesce(string_agg(h, '' ORDER BY h), '')) AS digest FROM (SELECT md5(row_to_json(t)::text) AS h FROM ${quoted(table)} t) s`);
    counts[table] = Number(row.count);
    // Sessions et audit changent lors de la préparation elle-même. Ils restent
    // explicitement classifiés/purgés et dans le dump restauré opérateur.
    if (table !== 'Session' && table !== 'AuditEvent') contents[table] = row.digest;
  }
  return { counts, contents, schemaDigest };
}
async function snapshot(actor: ResetActor, client: Reader) {
  const user = await actorRow(actor, client), target = await physicalTarget(client);
  if (await client.organization.count() !== 1) return resetFail('reset_multitenant', 'Une base multi-organisation ne peut pas être remise à zéro.');
  const inv = await inventory(client);
  const identityEffect = effect();
  if (identityEffect === 'client' && inv.counts.IdentitySubject !== 0) return resetFail('reset_identity_store', 'Un client partagé ne doit pas contenir de magasin d’identité local.');
  const planDigest = resetDigest(JSON.stringify({ target, actor: { id: user.id, org: user.organizationId }, identityEffect, release: release(), schemaDigest: inv.schemaDigest, contents: inv.contents }));
  const disabledReason = process.env.TEMPO_RESET_ENABLED !== '1' ? 'La préparation est désarmée par l’exploitant.'
    : !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(release()) ? 'La release de maintenance n’est pas configurée.' : null;
  const dto: ResetInspection = { readiness: disabledReason ? 'disabled' : 'ready', disabledReason,
    target: { environment: target.environment, databaseName: target.databaseName, organizationId: user.organizationId, organizationLabel: user.organization.name },
    retainedAdmin: { id: user.id, login: user.email, displayName: user.displayName || `${user.firstName} ${user.lastName}` },
    counts: { users: inv.counts.User, activity: Object.entries(inv.counts).filter(([name]) => !['User','Organization','IdentitySubject'].includes(name)).reduce((sum, [,count]) => sum+count,0), files: null, identitySubjects: inv.counts.IdentitySubject },
    identityEffect, planDigest, firstConfirmation: resetConfirmToken(target.environment, target.databaseName), validitySeconds: RESET_VALIDITY_SECONDS };
  return { user, target, ...inv, planDigest, dto };
}
export async function inspectEnvironmentReset({ actor }: { actor: ResetActor }): Promise<ResetInspection> {
  return db.$transaction(async (tx) => (await snapshot(actor, tx)).dto, { isolationLevel: 'RepeatableRead', timeout: 30_000 });
}
async function localEligible(user: User, client: Reader) {
  if (effect() === 'local') return user.identitySource === 'local' && !user.identitySubjectId;
  if (effect() !== 'client' || currentRuntimeEnvironment() !== 'dev' || user.identitySource !== 'dev-local'
    || user.identitySubjectId || user.email !== devAdminLogin() || !(process.env.TEMPO_DEV_ADMIN_PASSWORD ?? '').trim()) return false;
  const org = (process.env.TEMPO_DEV_ADMIN_ORG ?? '').trim();
  return Boolean(org && await client.organization.findFirst({ where: { id: user.organizationId, OR: [{ id: org }, { slug: org }] } }));
}
async function authenticate(user: User, password: string, client: Reader): Promise<AuthProof> {
  if (effect() !== 'local' && user.identitySource === 'shared' && user.identitySubjectId) {
    const subject = effect() === 'host' ? await authenticateSubject(user.email, password, client) : null;
    const identity = effect() === 'host' ? subject && { subjectId: subject.id, version: subject.version }
      : await getIdentityAuthority().authenticate(user.email, password);
    if (!identity || identity.subjectId !== user.identitySubjectId) return resetFail('reset_password', 'Réauthentification refusée.', 403);
    return { kind: 'shared', subjectId: identity.subjectId, version: identity.version };
  }
  if (!(await localEligible(user, client)) || !user.passwordHash || !(await verifyPassword(password, user.passwordHash))) return resetFail('reset_password', 'Réauthentification refusée.', 403);
  return { kind: 'local', digest: resetDigest(user.passwordHash), source: user.identitySource, login: user.email };
}
async function checkProof(user: User, proof: AuthProof, client: Reader, remote: boolean) {
  if (proof.kind === 'local') {
    if (!user.passwordHash || !digestEquals(resetDigest(user.passwordHash), proof.digest) || user.identitySource !== proof.source || user.email !== proof.login || !(await localEligible(user, client))) resetFail('reset_proof', 'La preuve locale a changé. Préparez une nouvelle autorisation.');
  } else {
    if (user.identitySource !== 'shared' || user.identitySubjectId !== proof.subjectId || effect() === 'local') resetFail('reset_proof', 'Le rattachement de l’administrateur a changé.');
    const state = effect() === 'host' ? await client.identitySubject.findUnique({ where: { id: proof.subjectId }, select: { status: true, version: true } })
      : remote ? await getIdentityAuthority().state(proof.subjectId) : { status: 'ACTIVE', version: proof.version };
    if (!state || state.status !== 'ACTIVE' || state.version !== proof.version) resetFail('reset_proof', 'La version d’identité a changé. Préparez une nouvelle autorisation.');
  }
}
async function refusal(actor: ResetActor, code: string) {
  if (!await db.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId } })) return;
  await db.auditEvent.create({ data: { organizationId: actor.organizationId, actorId: actor.id, action: 'environment.reset_refused', subjectType: 'organization', subjectId: actor.organizationId, data: { code } } }).catch(() => {});
}
export async function prepareEnvironmentReset(input: { actor: ResetActor; password: string; confirmation: string; expectedPlanDigest: string }) {
  const { actor } = input;
  try {
    if (typeof input.password !== 'string' || input.password.length > 200 || !input.password.length || typeof input.confirmation !== 'string' || input.confirmation.length > 300
      || !/^[a-f0-9]{64}$/.test(input.expectedPlanDigest)) resetFail('reset_input', 'Entrées de préparation invalides.', 422);
    const user = await actorRow(actor, db);
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${actor.id} AND "organizationId"=${actor.organizationId} FOR UPDATE`;
      await actorRow(actor, tx);
      const attempts = await tx.auditEvent.count({ where: { actorId: actor.id, organizationId: actor.organizationId, action: { in: ['environment.reset_attempt','environment.reset_refused'] }, createdAt: { gte: new Date(Date.now()-15*60000) } } });
      if (attempts >= 10) resetFail('reset_rate_limit', 'Trop de tentatives. Réessayez plus tard.', 403);
      await tx.auditEvent.create({ data: { organizationId: actor.organizationId, actorId: actor.id, action: 'environment.reset_attempt', subjectType: 'organization', subjectId: actor.organizationId } });
    });
    const proof = await authenticate(user, input.password, db); // bcrypt/HTTP AVANT les verrous.
    await checkProof(user, proof, db, true);
    const nonce = randomBytes(32).toString('base64url'), now = new Date();
    const outcome = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${actor.id} AND "organizationId"=${actor.organizationId} FOR UPDATE`;
      const snap = await snapshot(actor, tx);
      if (snap.dto.readiness !== 'ready') resetFail('reset_disabled', snap.dto.disabledReason!);
      if (input.confirmation !== snap.dto.firstConfirmation) resetFail('reset_confirmation', 'La confirmation ne correspond pas à la cible.');
      if (!digestEquals(input.expectedPlanDigest, snap.planDigest)) resetFail('reset_stale_plan', 'Le contenu a changé. Rechargez l’aperçu.');
      await checkProof(snap.user, proof, tx, false);
      await tx.environmentResetRequest.updateMany({ where: { actorId: actor.id, organizationId: actor.organizationId, status: 'prepared' }, data: { status: 'cancelled' } });
      const request = await tx.environmentResetRequest.create({ data: { id: randomUUID(), actorId: actor.id, organizationId: actor.organizationId,
        target: json<Prisma.InputJsonValue>(snap.target), planDigest: snap.planDigest, schemaDigest: snap.schemaDigest, release: release(), identityEffect: snap.dto.identityEffect,
        authProof: json<Prisma.InputJsonValue>(proof), nonceHash: resetDigest(nonce), createdAt: now, expiresAt: new Date(now.getTime()+RESET_VALIDITY_SECONDS*1000) } });
      return { ...snap.dto, requestId: request.id, expiresAt: request.expiresAt.toISOString() };
    }, { isolationLevel: 'Serializable', timeout: 30_000 });
    return { ...outcome, nonce };
  } catch (error) {
    const code = error instanceof IdentityUnavailableError ? 'reset_authority' : error instanceof Error && 'code' in error ? String(error.code) : 'reset_failed';
    await refusal(actor, code);
    if (error instanceof IdentityUnavailableError) return resetFail('reset_authority', 'L’autorité est indisponible. Aucune autorisation créée.', 503);
    throw error;
  }
}
function publicOperation(row: EnvironmentResetRequest): ResetOperation {
  return { requestId: row.id, actorId: row.actorId, organizationId: row.organizationId, target: json(row.target), planDigest: row.planDigest,
    schemaDigest: row.schemaDigest, release: row.release, status: row.status === 'prepared' && row.expiresAt.getTime() <= Date.now() ? 'expired' : row.status as ResetPhase,
    expiresAt: row.expiresAt.toISOString(), completedAt: row.completedAt?.toISOString() ?? null,
    identityEffect: row.identityEffect as ResetIdentityEffect, restoreReceiptSha256: json<VerifiedResetBackup | null>(row.backupReceipt)?.restoreReceiptSha256 ?? null };
}
export async function getEnvironmentResetStatus({ actor, requestId }: { actor: ResetActor; requestId: string }) {
  await actorRow(actor, db);
  const row = await db.environmentResetRequest.findFirst({ where: { id: requestId, actorId: actor.id, organizationId: actor.organizationId } });
  if (!row) return resetFail('reset_not_found', 'Autorisation introuvable.', 404);
  const { status, expiresAt, completedAt } = publicOperation(row);
  return { requestId, status, expiresAt, completedAt };
}
export async function cancelEnvironmentReset({ actor, requestId }: { actor: ResetActor; requestId: string }) {
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id=${actor.id} AND "organizationId"=${actor.organizationId} FOR UPDATE`;
    await actorRow(actor, tx);
    await tx.environmentResetRequest.updateMany({ where: { id: requestId, actorId: actor.id, organizationId: actor.organizationId, status: 'prepared' }, data: { status: 'cancelled' } });
  });
  return getEnvironmentResetStatus({ actor, requestId });
}
async function operator(client: Reader, barrier = false) {
  const [row] = await client.$queryRaw<Array<{ allowed: boolean; limit: number; otherConnections: number }>>`
    SELECT (current_user=session_user AND r.rolsuper AND r.oid<>d.datdba) AS allowed, d.datconnlimit AS limit,
    (SELECT count(*)::int FROM pg_stat_activity a JOIN pg_roles ar ON ar.oid=a.usesysid WHERE a.datid=d.oid AND a.pid<>pg_backend_pid() AND NOT ar.rolsuper) AS "otherConnections"
    FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`;
  if (!row?.allowed) resetFail('reset_operator', 'La commande exige un opérateur SQL superuser distinct du propriétaire applicatif.', 403);
  if (barrier && (row.limit !== 0 || row.otherConnections !== 0)) resetFail('reset_barrier', 'La barrière de maintenance n’est pas établie.');
}
export async function readEnvironmentResetOperation(requestId: string, client: PrismaClient): Promise<ResetOperation> {
  await operator(client);
  const row = await client.environmentResetRequest.findUnique({ where: { id: requestId } });
  if (!row) return resetFail('reset_not_found', 'Autorisation introuvable.', 404);
  return publicOperation(row);
}
async function validated(input: ResetExecutionInput, client: Reader, remote: boolean) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(input.nonce)) resetFail('reset_nonce', 'Code à usage unique invalide.', 403);
  const row = await client.environmentResetRequest.findUnique({ where: { id: input.requestId } });
  if (!row || !digestEquals(row.nonceHash, resetDigest(input.nonce))) return resetFail('reset_nonce', 'Code à usage unique invalide.', 403);
  const op = publicOperation(row);
  if (op.status !== 'prepared' || row.createdAt.getTime()>Date.now()) resetFail('reset_state', 'Autorisation expirée, consommée ou annulée.');
  if (input.confirmation !== resetSecondConfirmation(op.target)) resetFail('reset_confirmation', 'La deuxième confirmation ne correspond pas à la cible.');
  const snap = await snapshot({ id: row.actorId, organizationId: row.organizationId }, client);
  if (snap.dto.readiness !== 'ready' || row.release !== release() || row.identityEffect !== effect()
    || !sameTarget(op.target, snap.target) || row.schemaDigest !== snap.schemaDigest || !digestEquals(row.planDigest, snap.planDigest)) resetFail('reset_stale_plan', 'La cible, le contenu ou la release a changé depuis la préparation.');
  await checkProof(snap.user, json(row.authProof), client, remote);
  return { row, op, snap };
}
export async function validateEnvironmentResetExecution(input: ResetExecutionInput, client: PrismaClient): Promise<ResetOperation> {
  await operator(client);
  return (await validated(input, client, true)).op;
}
export async function executeEnvironmentReset(input: ResetExecutionInput & { verifiedBackup: VerifiedResetBackup }, client: PrismaClient): Promise<ResetOperation> {
  await operator(client, true);
  const before = await validated(input, client, true); // autorité distante hors verrou.
  assertResetBackup(input.verifiedBackup, before.op);
  const verifiedAt = Date.now();
  await client.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL lock_timeout='3s'");
    await tx.$executeRawUnsafe(`LOCK TABLE ${[...BUSINESS_TABLES,JOURNAL].map(quoted).join(',')} IN ACCESS EXCLUSIVE MODE`);
    assertResetProofFresh(verifiedAt);
    await operator(tx, true);
    const { snap, op } = await validated(input, tx, false);
    assertResetBackup(input.verifiedBackup, op);
    assertResetProofFresh(verifiedAt); // L’inventaire sous verrou ne peut prolonger la preuve distante.
    await tx.$queryRaw`SELECT public.tempo_consume_reset(${input.requestId},${resetDigest(input.nonce)},${JSON.stringify(input.verifiedBackup)}::jsonb)::text`;
    // Le journal et les migrations sont exclus explicitement. Aucun CASCADE :
    // une nouvelle FK/table oubliée fait échouer la transaction.
    await tx.$executeRawUnsafe(`TRUNCATE TABLE ${BUSINESS_TABLES.filter((name) => name !== 'IdentitySubject').map(quoted).join(',')} RESTART IDENTITY`);
    if (op.identityEffect === 'host') {
      const subjectId = snap.user.identitySubjectId;
      if (!subjectId) return resetFail('reset_identity', 'L’administrateur hôte doit posséder un sujet partagé.');
      await tx.identitySubject.deleteMany({ where: { id: { not: subjectId } } });
      await tx.identitySubject.update({ where: { id: subjectId }, data: { version: { increment: 1 } } });
    } else if (op.identityEffect === 'local') await tx.identitySubject.deleteMany();
    const oldOrg = snap.user.organization;
    await tx.organization.create({ data: { id: oldOrg.id, slug: oldOrg.slug, name: oldOrg.name, timezone: oldOrg.timezone, locale: oldOrg.locale, dailyMessagesEnabled: DEFAULT_DAILY_MESSAGES_ENABLED } });
    const defaults = await initializeTenantConfiguration(tx, oldOrg.id, yearOf(todayISO()));
    const u = snap.user;
    await tx.user.create({ data: { id: u.id, organizationId: oldOrg.id, email: u.email, firstName: u.firstName, lastName: u.lastName,
      displayName: u.displayName, passwordHash: op.identityEffect === 'local' || u.identitySource === 'dev-local' ? u.passwordHash : null,
      identitySource: u.identitySource, identitySubjectId: u.identitySubjectId, mustChangePassword: u.mustChangePassword,
      locale: u.locale, timezone: u.timezone, role: 'ADMIN', isSuperAdmin: true, status: 'ACTIVE', createdAt: u.createdAt, ...defaults } });
    await initializeTenantAdminRoles(tx, oldOrg.id, u.id);
    await tx.auditEvent.create({ data: { organizationId: oldOrg.id, actorId: u.id, action: 'environment.reset_committed', subjectType: 'organization', subjectId: oldOrg.id,
      data: { requestId: input.requestId, restoreReceiptSha256: input.verifiedBackup.restoreReceiptSha256, identityEffect: op.identityEffect, release: op.release } } });
  }, { isolationLevel: 'Serializable', timeout: 60_000 });
  return readEnvironmentResetOperation(input.requestId, client);
}
export async function completeEnvironmentReset(input: { requestId: string; restoreReceiptSha256: string }, client: PrismaClient): Promise<ResetOperation> {
  await operator(client, true);
  await client.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "EnvironmentResetRequest" WHERE id=${input.requestId} FOR UPDATE`;
    const row = await tx.environmentResetRequest.findUniqueOrThrow({ where: { id: input.requestId } });
    const op = publicOperation(row);
    if (op.restoreReceiptSha256 !== input.restoreReceiptSha256 || !['database_reset_uploads_pending','completed'].includes(op.status)) resetFail('reset_state', 'Reprise de maintenance incohérente.');
    if (!sameTarget(await physicalTarget(tx), op.target)) resetFail('reset_target', 'La cible de reprise a changé.');
    const user = await actorRow({ id: row.actorId, organizationId: row.organizationId }, tx);
    if (await tx.organization.count() !== 1 || await tx.user.count() !== 1 || !user.siteId || !user.workScheduleId) resetFail('reset_baseline', 'Le socle après remise à zéro est incomplet.');
    const baseline = await inventory(tx);
    const allowed = new Set(['Organization','User','AuditEvent','IdentitySubject','DailyMessage','Site','WorkSchedule','WorkScheduleDay','HolidayCalendar','Holiday','LeaveType','LeavePolicy','AclRole','UserAclRole']);
    if (Object.entries(baseline.counts).some(([name,count]) => !allowed.has(name) && count !== 0)
      || baseline.counts.HolidayCalendar !== 1 || baseline.counts.Site !== 1 || baseline.counts.WorkSchedule !== 1
      || baseline.counts.WorkScheduleDay !== 7 || baseline.counts.LeaveType !== 8 || baseline.counts.LeavePolicy !== 8
      || baseline.counts.AclRole !== 4 || baseline.counts.UserAclRole !== 2 || baseline.counts.Holiday < 20
      || baseline.counts.IdentitySubject !== (op.identityEffect === 'host' ? 1 : 0)) resetFail('reset_baseline', 'Le socle vérifié ne correspond pas au gabarit officiel.');
    if (op.status !== 'completed') await tx.environmentResetRequest.update({ where: { id: row.id }, data: { status: 'completed', completedAt: new Date() } });
  });
  return readEnvironmentResetOperation(input.requestId, client);
}
