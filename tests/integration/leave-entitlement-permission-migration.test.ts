import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { db } from '@/server/db';

const MIGRATION = readFileSync('prisma/migrations/20261005110000_leave_entitlement_cases/migration.sql', 'utf8');
const GRANT_MARKER = '-- Droits des dossiers de droits';
if (!MIGRATION.includes(GRANT_MARKER)) throw new Error('Partie octroi introuvable dans la migration.');
const GRANT_SQL = MIGRATION.slice(MIGRATION.indexOf(GRANT_MARKER));

describe.skipIf(!process.env.DATABASE_URL)('migration des droits dossiers de droits', () => {
  let organizationId = '';

  afterAll(async () => {
    if (!organizationId) return;
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.aclRole.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('ajoute les deux droits aux profils système d’administration, une fois', async () => {
    const run = `leave-entitlement-${randomUUID()}`;
    organizationId = (await db.organization.create({ data: { name: run, slug: run } })).id;
    const admin = await db.aclRole.create({ data: { organizationId, name: 'Administration', isSystem: true, sortOrder: 0, kind: 'APP', permissions: ['user.manage'] } });
    const alreadyManage = await db.aclRole.create({ data: { organizationId, name: 'Administration manage', isSystem: true, sortOrder: 0, kind: 'APP', permissions: ['leaveentitlement.manage'] } });
    const alreadyDecide = await db.aclRole.create({ data: { organizationId, name: 'Administration decide', isSystem: true, sortOrder: 0, kind: 'APP', permissions: ['leaveentitlement.decide'] } });
    const custom = await db.aclRole.create({ data: { organizationId, name: 'Custom', sortOrder: 0, permissions: ['user.manage'] } });
    const manager = await db.aclRole.create({ data: { organizationId, name: 'Manager', isSystem: true, sortOrder: 100, kind: 'GRADE', permissions: ['team.assign.self'] } });

    await db.$executeRawUnsafe(GRANT_SQL);
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: admin.id } })).toMatchObject({ permissions: ['user.manage', 'leaveentitlement.decide', 'leaveentitlement.manage'] });
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: alreadyManage.id } })).toMatchObject({ permissions: ['leaveentitlement.manage', 'leaveentitlement.decide'] });
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: alreadyDecide.id } })).toMatchObject({ permissions: ['leaveentitlement.decide', 'leaveentitlement.manage'] });
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: custom.id } })).toEqual(custom);
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: manager.id } })).toEqual(manager);

    const afterFirst = await db.aclRole.findMany({ where: { organizationId } });
    await db.$executeRawUnsafe(GRANT_SQL);
    expect(await db.aclRole.findMany({ where: { organizationId } })).toEqual(afterFirst);
    expect(await db.auditEvent.count({ where: { organizationId } })).toBe(3);
  });
});
