import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Prisma, type User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { getFeatureConfiguration, getFeatureState, getFeatureStates, listFeatureConfigurationScopes, requireFeatureEnabled, updateFeatureConfiguration } from '@/server/services/feature-configuration';
import { getMessagingEnabled, sendMessage, setMessagingEnabled } from '@/server/services/messages';
import { broadcastDailyMessage, listDashboardDailyMessages, setDailyMessagesEnabled } from '@/server/services/daily-messages';
import { withSerializable } from '@/server/services/transactions';
import { todayISO } from '@/lib/dates';
import { setSchoolHolidaysZone } from '@/server/services/school-holidays';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function waitForDatabaseLock(pid: number) {
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>(Prisma.sql`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE pid = ${pid} AND NOT granted) AS waiting`);
    if (row.waiting) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('La requête synthétique ne s’est pas mise en attente du verrou.');
}

describe.skipIf(!process.env.DATABASE_URL)('configuration des fonctionnalités : autorité et transactions réelles', () => {
  let organizationId = ''; let foreignOrg = ''; let teamId = ''; let otherTeam = ''; let foreignTeam = '';
  let admin: User; let manager: User; let person: User; let recipient: User;
  beforeEach(async () => {
    const key = `features-${randomUUID()}`;
    organizationId = (await db.organization.create({ data: { name: 'Fonctionnalités synthétiques', slug: key, messagingEnabled: true, dailyMessagesEnabled: false, settings: { preserved: true } } })).id;
    foreignOrg = (await db.organization.create({ data: { name: 'Autre entreprise synthétique', slug: `${key}-foreign` } })).id;
    [admin, manager, person, recipient] = await Promise.all(['admin', 'manager', 'person', 'recipient'].map((name) => db.user.create({ data: {
      organizationId, email: `${key}-${name}@example.invalid`, firstName: name, lastName: 'Synthétique', isSuperAdmin: name === 'admin',
    } })));
    await db.userPermissionOverride.createMany({ data: [
      { userId: manager.id, permission: 'coverage.rule.manage.assigned', effect: 'ALLOW' },
      { userId: manager.id, permission: 'daily-message.manage.team', effect: 'ALLOW' },
      { userId: manager.id, permission: 'team.manage', effect: 'DENY' },
      { userId: manager.id, permission: 'user.manage', effect: 'DENY' },
    ] });
    teamId = (await db.team.create({ data: { organizationId, name: 'Équipe A', managerId: manager.id } })).id;
    otherTeam = (await db.team.create({ data: { organizationId, name: 'Équipe B' } })).id;
    foreignTeam = (await db.team.create({ data: { organizationId: foreignOrg, name: 'Équipe étrangère' } })).id;
    await db.user.updateMany({ where: { id: { in: [person.id, recipient.id] } }, data: { primaryTeamId: teamId } });
  });
  afterEach(async () => {
    if (!organizationId) return;
    const scope = { organizationId: { in: [organizationId, foreignOrg] } };
    await db.notification.deleteMany({ where: { user: scope } });
    await db.message.deleteMany({ where: scope });
    await db.dailyMessageConfig.deleteMany({ where: scope });
    await db.dailyMessage.deleteMany({ where: scope });
    await db.teamAttendancePolicy.deleteMany({ where: scope });
    await db.schoolHolidayPeriod.deleteMany({ where: scope });
    await db.auditEvent.deleteMany({ where: scope });
    await db.user.updateMany({ where: scope, data: { primaryTeamId: null } });
    await db.team.deleteMany({ where: scope });
    await db.user.deleteMany({ where: scope });
    await db.organization.deleteMany({ where: { id: { in: [organizationId, foreignOrg] } } });
    organizationId = '';
  });
  const change = async (changes: Parameters<typeof updateFeatureConfiguration>[1]['changes'], selectedTeam?: string, actor = admin) => {
    const current = await getFeatureConfiguration(actor, { teamId: selectedTeam });
    return updateFeatureConfiguration(actor, { teamId: selectedTeam, expectedVersion: current.version, expectedOrganizationVersion: current.organizationVersion, changes });
  };
  const messageInput = () => ({ recipientId: recipient.id, subject: 'Message synthétique', body: 'Aucune donnée réelle.' });

  it('une lecture respecte les anciens interrupteurs et ne crée aucune configuration', async () => {
    const before = await db.organization.findUniqueOrThrow({ where: { id: organizationId } });
    expect((await getFeatureState(organizationId)).enabled).toMatchObject({ daily_messages: false, messaging: true, attendance: true });
    expect(await listDashboardDailyMessages(admin, todayISO())).toEqual([]);
    expect(await db.organizationFeatureConfig.count({ where: { organizationId } })).toBe(0);
    expect(await db.teamFeatureConfig.count({ where: { organizationId } })).toBe(0);
    await setMessagingEnabled(admin, true);
    await setDailyMessagesEnabled(admin, false);
    expect(await db.organizationFeatureConfig.count({ where: { organizationId } })).toBe(0);
    expect(await db.auditEvent.count({ where: { organizationId } })).toBe(0);
    expect(await db.organization.findUniqueOrThrow({ where: { id: organizationId } })).toEqual(before);
  });
  it('applique héritage et plafond entreprise, avec réactivation conservant les choix d’équipe', async () => {
    await change({ attendance: false }, teamId, manager);
    expect((await getFeatureStates(organizationId, [teamId, otherTeam])).teams[otherTeam].enabled.attendance).toBe(true);
    await change({ attendance: false });
    await expect(change({ attendance: true }, teamId, manager)).rejects.toMatchObject({ code: 'organization_feature_disabled' });
    await change({ attendance: true });
    expect((await getFeatureState(organizationId, { teamId })).enabled.attendance).toBe(false);
    await change({ attendance: null }, teamId, manager);
    expect((await getFeatureState(organizationId, { teamId })).enabled.attendance).toBe(true);
  });
  it('refuse les faux périmètres, le salarié, le manager d’une autre équipe et le compte inactif', async () => {
    expect(await listFeatureConfigurationScopes(manager)).toEqual({ canManageOrganization: false, teams: [{ id: teamId, name: 'Équipe A' }] });
    await expect(getFeatureConfiguration(person)).rejects.toMatchObject({ status: 403 });
    await expect(getFeatureConfiguration(manager, { teamId: otherTeam })).rejects.toMatchObject({ status: 403 });
    await expect(getFeatureConfiguration(admin, { teamId: foreignTeam })).rejects.toMatchObject({ status: 403 });
    await expect(getFeatureState(organizationId, { teamId: foreignTeam })).rejects.toMatchObject({ status: 404 });
    await expect(getFeatureConfiguration({ ...admin, organizationId: foreignOrg })).rejects.toMatchObject({ status: 403 });
    await db.user.update({ where: { id: manager.id }, data: { status: 'DISABLED' } });
    await expect(getFeatureConfiguration(manager, { teamId })).rejects.toMatchObject({ status: 403 });
  });
  it('réserve l’héritage aux fonctions du bon périmètre et refuse les versions périmées', async () => {
    await expect(change({ messaging: false }, teamId, manager)).rejects.toMatchObject({ code: 'organization_feature' });
    await change({ team_events: false });
    await expect(updateFeatureConfiguration(admin, { expectedVersion: 0, changes: { team_events: true } })).rejects.toMatchObject({ code: 'stale_feature_configuration' });
    await expect(updateFeatureConfiguration(manager, { teamId, expectedVersion: 0, expectedOrganizationVersion: 0, changes: { attendance: false } })).rejects.toMatchObject({ code: 'stale_feature_configuration' });
    expect(await db.teamFeatureConfig.count({ where: { organizationId } })).toBe(0);
  });
  it('rejette les conteneurs et identifiants non typés avant Prisma, sans aucune écriture', async () => {
    for (const value of [null, [], 'team', { teamId: [] }, { teamId: '' }, { teamId: ' ' }, { teamId: 'x'.repeat(129) }, { teamId: 42 }, { teamId: null }]) {
      await expect(getFeatureConfiguration(admin, value as never)).rejects.toMatchObject({ code: 'invalid_feature_scope' });
      await expect(updateFeatureConfiguration(admin, value as never)).rejects.toMatchObject({ code: 'invalid_feature_scope' });
    }
    for (const version of [undefined, -1, 1.5, '0', NaN]) await expect(updateFeatureConfiguration(admin, { expectedVersion: version as never, changes: { messaging: false } })).rejects.toMatchObject({ code: 'invalid_feature_version' });
    await expect(updateFeatureConfiguration(admin, { expectedVersion: 0, changes: null as never })).rejects.toMatchObject({ code: 'invalid_features' });
    await expect(getFeatureStates(organizationId, [''])).rejects.toMatchObject({ code: 'invalid_feature_scope' });
    expect(await db.organizationFeatureConfig.count({ where: { organizationId } })).toBe(0);
    expect(await db.auditEvent.count({ where: { organizationId } })).toBe(0);
  });
  it('une seule sauvegarde concurrente d’une même version réussit', async () => {
    const results = await Promise.allSettled([
      updateFeatureConfiguration(admin, { expectedVersion: 0, changes: { team_events: false } }),
      updateFeatureConfiguration(admin, { expectedVersion: 0, changes: { attendance: false } }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { code: 'stale_feature_configuration' } });
    expect(await db.organizationFeatureConfig.count({ where: { organizationId } })).toBe(1);
    expect(await db.auditEvent.count({ where: { organizationId, action: 'features.configuration.updated' } })).toBe(1);
  });
  it('ne réécrit ni le témoin ni la date d’arrêt pour une configuration inchangée', async () => {
    await change({ attendance: false });
    const before = await db.organization.findUniqueOrThrow({ where: { id: organizationId } });
    const config = await db.organizationFeatureConfig.findUniqueOrThrow({ where: { organizationId } });
    const stopped = (await getFeatureState(organizationId)).disabledSince.attendance;
    expect(stopped).not.toBeNull();
    await change({ attendance: false });
    expect(await db.organization.findUniqueOrThrow({ where: { id: organizationId } })).toEqual(before);
    expect(await db.organizationFeatureConfig.findUniqueOrThrow({ where: { organizationId } })).toEqual(config);
    expect((await getFeatureState(organizationId)).disabledSince.attendance_web).toBe(stopped);
  });
  it('les anciens interrupteurs et le nouvel écran partagent une autorité, sans perdre les valeurs initiales', async () => {
    await setMessagingEnabled(admin, false);
    expect(await getMessagingEnabled(organizationId)).toBe(false);
    await expect(sendMessage(person, messageInput())).rejects.toMatchObject({ code: 'feature_disabled' });
    await change({ messaging: null });
    expect(await getMessagingEnabled(organizationId)).toBe(true);
    await setDailyMessagesEnabled(admin, true);
    expect((await getFeatureState(organizationId)).enabled.daily_messages).toBe(true);
    await change({ daily_messages: false });
    expect((await db.organization.findUniqueOrThrow({ where: { id: organizationId } })).dailyMessagesEnabled).toBe(false);
    expect(await listDashboardDailyMessages(admin, todayISO())).toEqual([]);
  });
  it('le retour au réglage initial garde une messagerie initialement coupée', async () => {
    await db.organization.update({ where: { id: organizationId }, data: { messagingEnabled: false } });
    await change({ messaging: true });
    const feature = (await getFeatureConfiguration(admin)).features.find((entry) => entry.key === 'messaging');
    expect(feature).toMatchObject({ initialEnabled: false, configured: true, effective: true });
    await change({ messaging: null });
    expect(await getMessagingEnabled(organizationId)).toBe(false);
  });
  it('la zone scolaire reste dynamique tant qu’aucun choix de fonctionnalité ne la surcharge', async () => {
    await change({ attendance: false });
    expect((await getFeatureState(organizationId)).enabled.school_holidays).toBe(false);
    await setSchoolHolidaysZone(admin, 'A');
    expect((await getFeatureState(organizationId)).enabled.school_holidays).toBe(true);
    await change({ school_holidays: false });
    await setSchoolHolidaysZone(admin, 'B');
    expect((await getFeatureState(organizationId)).enabled.school_holidays).toBe(false);
    await change({ school_holidays: null });
    expect((await getFeatureState(organizationId)).enabled.school_holidays).toBe(true);
  });
  it('envoie message, notification idempotente et audit dans la même transaction, sans email', async () => {
    const sent = await sendMessage(person, messageInput());
    expect(await db.notification.findMany({ where: { userId: recipient.id, sourceKey: `message:${sent.id}` } })).toHaveLength(1);
    expect(await db.auditEvent.count({ where: { organizationId, action: 'message.send', subjectId: sent.id } })).toBe(1);
    expect(await db.emailOutbox.count({ where: { organizationId } })).toBe(0);
    await change({ messaging: false, attendance: false, team_planning: false });
    expect(await db.message.findUnique({ where: { id: sent.id } })).toEqual(sent);
    expect((await db.organization.findUniqueOrThrow({ where: { id: organizationId } })).settings).toEqual({ preserved: true });
  });
  it('ne diffuse ni ne montre un bandeau dans une équipe désactivée', async () => {
    await setDailyMessagesEnabled(admin, true);
    const message = await db.dailyMessage.create({ data: { organizationId, createdById: admin.id, text: 'Bandeau synthétique', theme: 'Équipe', tone: 'Humour' } });
    await db.dailyMessageConfig.createMany({ data: [teamId, otherTeam].map((id) => ({ organizationId, teamId: id, mode: 'MANUAL', manualMessageId: message.id })) });
    const before = await db.dailyMessageConfig.findUniqueOrThrow({ where: { teamId } });
    await change({ daily_messages: false }, teamId, manager);
    const result = await broadcastDailyMessage(admin, message.id);
    expect(result.teamIds).toEqual([otherTeam]);
    expect(await db.dailyMessageConfig.findUniqueOrThrow({ where: { teamId } })).toEqual(before);
    expect(await listDashboardDailyMessages(person, todayISO())).toEqual([]);
    expect((await listDashboardDailyMessages(admin, todayISO())).map((row) => row.teamId)).toEqual([otherTeam]);
  });
  it('une intention commencée pendant la désactivation relit OFF après attente, même sans ancienne ligne de configuration', async () => {
    const changed = deferred(); const release = deferred(); const readerPid = deferred<number>();
    const writer = withSerializable(async (tx) => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`tempo:features:${organizationId}`}, 0))`);
      await tx.organizationFeatureConfig.create({ data: { organizationId, values: { messaging: false }, disabledAt: { messaging: new Date().toISOString() } } });
      await tx.organization.update({ where: { id: organizationId }, data: { updatedAt: new Date() } });
      changed.resolve(); await release.promise;
    });
    await changed.promise;
    const reader = withSerializable(async (tx) => {
      const [backend] = await tx.$queryRaw<Array<{ pid: number }>>(Prisma.sql`SELECT pg_backend_pid() AS pid`);
      readerPid.resolve(backend.pid);
      await requireFeatureEnabled(tx, organizationId, 'messaging');
      return tx.message.create({ data: { organizationId, senderId: person.id, recipientId: recipient.id, subject: '', body: 'Ne doit pas passer' } });
    }).then((value) => ({ value, error: null }), (error: unknown) => ({ value: null, error }));
    try { await waitForDatabaseLock(await readerPid.promise); } finally { release.resolve(); }
    await writer;
    const outcome = await reader;
    expect(outcome.error).toMatchObject({ code: 'feature_disabled' });
    expect(await db.message.count({ where: { organizationId } })).toBe(0);
  });
  it('la configuration attend la fin d’une intention déjà autorisée avant de fermer les suivantes', async () => {
    const entered = deferred(); const release = deferred();
    const reader = withSerializable(async (tx) => {
      await requireFeatureEnabled(tx, organizationId, 'messaging');
      entered.resolve(); await release.promise;
      return tx.message.create({ data: { organizationId, senderId: person.id, recipientId: recipient.id, subject: '', body: 'Intention déjà autorisée' } });
    });
    await entered.promise;
    const stop = updateFeatureConfiguration(admin, { expectedVersion: 0, changes: { messaging: false } });
    try {
      const deadline = Date.now() + 1500;
      let waiting = false;
      while (!waiting && Date.now() < deadline) {
        const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>(Prisma.sql`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND mode = 'ExclusiveLock' AND NOT granted
          AND objid = (hashtextextended(${`tempo:features:${organizationId}`}, 0) & 4294967295)::oid) AS waiting`);
        waiting = row.waiting;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
    } finally { release.resolve(); }
    const message = await reader;
    await stop;
    expect(await db.message.findUnique({ where: { id: message.id } })).not.toBeNull();
    await expect(sendMessage(person, messageInput())).rejects.toMatchObject({ code: 'feature_disabled' });
  });
  it('reste compatible avec un ancien flux Team puis audit Organization, sans inversion de verrou FK', async () => {
    const entered = deferred<number>(); const release = deferred();
    const legacy = withSerializable(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "Team" WHERE id = ${teamId} FOR UPDATE`);
      const [backend] = await tx.$queryRaw<Array<{ pid: number }>>(Prisma.sql`SELECT pg_backend_pid() AS pid`);
      entered.resolve(backend.pid); await release.promise;
      await tx.auditEvent.create({ data: { organizationId, actorId: person.id, action: 'synthetic.legacy', subjectType: 'Team', subjectId: teamId } });
    });
    const legacyPid = await entered.promise;
    const config = updateFeatureConfiguration(admin, { teamId, expectedVersion: 0, expectedOrganizationVersion: 0, changes: { attendance: false } });
    try {
      const deadline = Date.now() + 1500;
      let waiting = false;
      while (!waiting && Date.now() < deadline) {
        const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>(Prisma.sql`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE ${legacyPid} = ANY(pg_blocking_pids(pid))) AS waiting`);
        waiting = row.waiting;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
    } finally { release.resolve(); }
    await legacy; await config;
    expect((await getFeatureState(organizationId, { teamId })).enabled.attendance).toBe(false);
    expect(await db.auditEvent.count({ where: { organizationId, action: 'synthetic.legacy' } })).toBe(1);
  });
});
