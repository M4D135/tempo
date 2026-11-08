import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';

describe.skipIf(!process.env.DATABASE_URL)('migration du droit « règles de congés » des profils Administration', () => {
  let organizationId = '';
  afterAll(async () => {
    if (!organizationId) return;
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.aclRole.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('ajoute le droit au seul profil système d’administration, une fois', async () => {
    const run = `leave-rules-${randomUUID()}`;
    organizationId = (await db.organization.create({ data: { name: run, slug: run } })).id;
    const admin = await db.aclRole.create({ data: { organizationId, name: 'Administration renommée', isSystem: true,
      sortOrder: 0, kind: 'APP', permissions: ['user.manage', 'permission.personnalisee'] } });
    const alreadyGranted = await db.aclRole.create({ data: { organizationId, name: 'Administration bis', isSystem: true,
      sortOrder: 0, kind: 'APP', permissions: ['leaverules.manage'] } });
    const custom = await db.aclRole.create({ data: { organizationId, name: 'Administration', sortOrder: 0, permissions: ['user.manage'] } });
    const manager = await db.aclRole.create({ data: { organizationId, name: 'Manager', isSystem: true, sortOrder: 100, kind: 'GRADE', permissions: ['team.assign.self'] } });
    const sql = readFileSync('prisma/migrations/20261005090000_system_admin_leave_rules_permission/migration.sql', 'utf8');

    await db.$executeRawUnsafe(sql);
    const migrated = await db.aclRole.findUniqueOrThrow({ where: { id: admin.id } });
    expect(migrated.permissions).toEqual(['user.manage', 'permission.personnalisee', 'leaverules.manage']);
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: alreadyGranted.id } })).toEqual(alreadyGranted);
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: custom.id } })).toEqual(custom);
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: manager.id } })).toEqual(manager);

    await db.$executeRawUnsafe(sql);
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: admin.id } })).toEqual(migrated);
    const audits = await db.auditEvent.findMany({ where: { organizationId } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ subjectId: admin.id, data: { added: ['leaverules.manage'] } });
  });
});
