import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';

describe.skipIf(!process.env.DATABASE_URL)('migration T6 des profils Administration', () => {
  let organizationId = '';
  afterAll(async () => {
    if (!organizationId) return;
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.aclRole.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('ajoute les deux droits manquants, préserve les autres profils et ne réécrit rien au second passage', async () => {
    const run = `t6-${randomUUID()}`;
    organizationId = (await db.organization.create({ data: { name: run, slug: run } })).id;
    const admin = await db.aclRole.create({ data: { organizationId, name: 'Administration renommée', isSystem: true,
      sortOrder: 0, kind: 'APP', permissions: ['user.manage', 'permission.personnalisee'] } });
    const custom = await db.aclRole.create({ data: { organizationId, name: 'Administration', sortOrder: 0, permissions: ['user.manage'] } });
    const manager = await db.aclRole.create({ data: { organizationId, name: 'Manager', isSystem: true, sortOrder: 100, kind: 'GRADE', permissions: ['team.assign.self'] } });
    const sql = readFileSync('prisma/migrations/20261004180000_system_admin_retention_permissions/migration.sql', 'utf8');
    await db.$executeRawUnsafe(sql);
    const migrated = await db.aclRole.findUniqueOrThrow({ where: { id: admin.id } });
    expect(migrated.permissions).toEqual(['user.manage', 'permission.personnalisee', 'retention.manage', 'team.assign.self']);
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: custom.id } })).toEqual(custom);
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: manager.id } })).toEqual(manager);
    await db.$executeRawUnsafe(sql);
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: admin.id } })).toEqual(migrated);
    const audits = await db.auditEvent.findMany({ where: { organizationId } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ subjectId: admin.id, data: { added: ['retention.manage', 'team.assign.self'] } });
  });
});
