// Constat X4 : l'alerte d'échec d'une tâche crée une notification interne, une
// seule par unité et par heure. Le premier bloc lance le vrai script sur une
// organisation sans superadministrateur (repli user.manage).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import { notifyJobFailure } from '@/server/services/job-failure-alert';

const run = promisify(execFile);
const RUN = `job-failure-${Date.now()}`;

describe.skipIf(!process.env.DATABASE_URL)('notification interne d’échec de tâche', () => {
  let organizationId = '';
  let adminId = '';
  let employeeId = '';
  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: RUN, slug: RUN } })).id;
    const role = await db.aclRole.create({ data: { organizationId, name: 'Administration', permissions: ['user.manage'] } });
    adminId = (await db.user.create({ data: { organizationId, email: `${RUN}-admin@test.local`, firstName: 'Ada', lastName: 'Admin' } })).id;
    employeeId = (await db.user.create({ data: { organizationId, email: `${RUN}-employee@test.local`, firstName: 'Léa', lastName: 'Équipe' } })).id;
    await db.userAclRole.create({ data: { userId: adminId, roleId: role.id } });
  });
  afterAll(async () => {
    if (!organizationId) return;
    await db.notification.deleteMany({ where: { user: { organizationId } } });
    await db.userAclRole.deleteMany({ where: { user: { organizationId } } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.aclRole.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('prévient les administrateurs une fois par heure, sans détail technique', async () => {
    const notifyFailure = () => run('npx', ['tsx', 'scripts/notify-job-failure.ts', 'tempo-accrual.service', organizationId], { env: process.env });
    await notifyFailure();
    await notifyFailure();
    const rows = await db.notification.findMany({ where: { user: { organizationId }, type: 'job_failure' } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: adminId, title: 'Une tâche planifiée de Tempo a échoué', actionUrl: '/admin' });
    expect(rows[0].body).toContain('tempo-accrual');
    expect(await db.notification.count({ where: { userId: employeeId } })).toBe(0);
  });
  it('refuse une unité étrangère à Tempo', async () => {
    await expect(run('npx', ['tsx', 'scripts/notify-job-failure.ts', 'autre.service'], { env: process.env })).rejects.toMatchObject({ code: 1 });
  });
});

// Décision 3 (relecture du lot 17) : le bandeau des tâches est réservé aux
// superadministrateurs, car JobRun est globale à la plateforme. L'alerte va
// donc aux superadministrateurs actifs ; les porteurs de user.manage ne la
// reçoivent que s'il n'existe aucun superadministrateur actif.
describe.skipIf(!process.env.DATABASE_URL)('destinataires de l’alerte d’échec de tâche', () => {
  const PREFIX = `job-failure-recipients-${Date.now()}`;
  const NOW = new Date('2030-01-07T10:15:00Z');
  const orgs: Record<'withSuper' | 'withoutSuper' | 'formerSuper', string> = { withSuper: '', withoutSuper: '', formerSuper: '' };
  const users: Record<string, string> = {};

  async function organization(key: keyof typeof orgs) {
    const slug = `${PREFIX}-${key.toLowerCase()}`;
    orgs[key] = (await db.organization.create({ data: { name: slug, slug } })).id;
    return (await db.aclRole.create({ data: { organizationId: orgs[key], name: 'Administration', permissions: ['user.manage'] } })).id;
  }
  async function person(key: string, organizationId: string, data: { isSuperAdmin?: boolean; status?: 'ACTIVE' | 'DISABLED'; deletedAt?: Date; roleId?: string } = {}) {
    const { roleId, ...fields } = data;
    users[key] = (await db.user.create({ data: { organizationId, email: `${PREFIX}-${key.toLowerCase()}@test.local`, firstName: key, lastName: 'Test', ...fields } })).id;
    if (roleId) await db.userAclRole.create({ data: { userId: users[key], roleId } });
  }
  const received = async (organizationIds: string[]) => (await db.notification.findMany({
    where: { type: 'job_failure', user: { organizationId: { in: organizationIds } } }, select: { userId: true },
  })).map((row) => row.userId).sort();

  beforeAll(async () => {
    const roleWithSuper = await organization('withSuper');
    await person('SuperActive', orgs.withSuper, { isSuperAdmin: true });
    await person('AdminWithSuper', orgs.withSuper, { roleId: roleWithSuper });
    const roleWithoutSuper = await organization('withoutSuper');
    await person('AdminWithoutSuper', orgs.withoutSuper, { roleId: roleWithoutSuper });
    await person('AdminDisabled', orgs.withoutSuper, { roleId: roleWithoutSuper, status: 'DISABLED' });
    await person('Employee', orgs.withoutSuper);
    const roleFormerSuper = await organization('formerSuper');
    await person('SuperDisabled', orgs.formerSuper, { isSuperAdmin: true, status: 'DISABLED' });
    await person('SuperDeleted', orgs.formerSuper, { isSuperAdmin: true, deletedAt: new Date('2030-01-01T00:00:00Z') });
    await person('AdminFormerSuper', orgs.formerSuper, { roleId: roleFormerSuper });
  });
  afterEach(async () => {
    await db.notification.deleteMany({ where: { user: { organizationId: { in: Object.values(orgs) } } } });
  });
  afterAll(async () => {
    const organizationIds = Object.values(orgs).filter(Boolean);
    if (!organizationIds.length) return;
    await db.notification.deleteMany({ where: { user: { organizationId: { in: organizationIds } } } });
    await db.userAclRole.deleteMany({ where: { user: { organizationId: { in: organizationIds } } } });
    await db.user.deleteMany({ where: { organizationId: { in: organizationIds } } });
    await db.aclRole.deleteMany({ where: { organizationId: { in: organizationIds } } });
    await db.organization.deleteMany({ where: { id: { in: organizationIds } } });
  });

  it('prévient seulement le superadministrateur actif quand il en existe un sur la plateforme', async () => {
    const scope = Object.values(orgs);
    const result = await notifyJobFailure({ unit: 'tempo-accrual.service', now: NOW, organizationIds: scope });
    expect(result).toEqual({ created: 1, fallback: false });
    expect(await received(scope)).toEqual([users.SuperActive]);
    const [row] = await db.notification.findMany({ where: { userId: users.SuperActive, type: 'job_failure' } });
    expect(row).toMatchObject({ title: 'Une tâche planifiée de Tempo a échoué', actionUrl: '/admin', sourceKey: 'job-failure:tempo-accrual.service:2030-01-07T10' });
    expect(row.body).toBe('tempo-accrual — consultez le journal du serveur ; la tâche sera relancée à son prochain horaire.');
    // Idempotence inchangée : une seule notification par unité et par heure.
    expect(await notifyJobFailure({ unit: 'tempo-accrual.service', now: new Date('2030-01-07T10:59:00Z'), organizationIds: scope })).toEqual({ created: 0, fallback: false });
  });

  it('se replie sur les porteurs actifs de user.manage de chaque organisation sans superadministrateur actif', async () => {
    const scope = [orgs.withoutSuper, orgs.formerSuper];
    const result = await notifyJobFailure({ unit: 'tempo-retention.service', now: NOW, organizationIds: scope });
    expect(result).toEqual({ created: 2, fallback: true });
    expect(await received(scope)).toEqual([users.AdminWithoutSuper, users.AdminFormerSuper].sort());
    const rows = await db.notification.findMany({ where: { type: 'job_failure', user: { organizationId: { in: scope } } }, select: { user: { select: { organizationId: true } }, userId: true } });
    for (const row of rows) expect(row.user.organizationId).toBe(row.userId === users.AdminWithoutSuper ? orgs.withoutSuper : orgs.formerSuper);
  });
});
