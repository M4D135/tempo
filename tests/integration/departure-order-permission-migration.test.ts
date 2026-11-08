import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';

import { readFileSync } from 'node:fs';

// Un dossier de migration Prisma ne contient que migration.sql : le test en exécute la partie
// « octroi du droit », lue dans le fichier réel, pour ne jamais diverger de ce qui est déployé.
const MIGRATION = readFileSync('prisma/migrations/20261005100000_departure_orders/migration.sql', 'utf8');
const GRANT_MARKER = '-- Droit de consignation';
if (!MIGRATION.includes(GRANT_MARKER)) throw new Error('Partie octroi introuvable dans la migration.');
const GRANT_SQL = MIGRATION.slice(MIGRATION.indexOf(GRANT_MARKER));

describe.skipIf(!process.env.DATABASE_URL)('migration du droit ordre des départs', () => {
  let organizationId = '';

  afterAll(async () => {
    if (!organizationId) return;
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.aclRole.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('ajoute le droit au seul profil système d’administration, une fois', async () => {
    const run = `departure-order-${randomUUID()}`;
    organizationId = (await db.organization.create({ data: { name: run, slug: run } })).id;
    const admin = await db.aclRole.create({ data: { organizationId, name: 'Administration renommée', isSystem: true, sortOrder: 0, kind: 'APP', permissions: ['user.manage'] } });
    const alreadyGranted = await db.aclRole.create({ data: { organizationId, name: 'Administration bis', isSystem: true, sortOrder: 0, kind: 'APP', permissions: ['departureorder.manage'] } });
    const custom = await db.aclRole.create({ data: { organizationId, name: 'Administration', sortOrder: 0, permissions: ['user.manage'] } });
    const manager = await db.aclRole.create({ data: { organizationId, name: 'Manager', isSystem: true, sortOrder: 100, kind: 'GRADE', permissions: ['team.assign.self'] } });

    await db.$executeRawUnsafe(GRANT_SQL);
    const migrated = await db.aclRole.findUniqueOrThrow({ where: { id: admin.id } });
    expect(migrated.permissions).toEqual(['user.manage', 'departureorder.manage']);
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: alreadyGranted.id } })).toEqual(alreadyGranted);
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: custom.id } })).toEqual(custom);
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: manager.id } })).toEqual(manager);

    await db.$executeRawUnsafe(GRANT_SQL);
    expect(await db.aclRole.findUniqueOrThrow({ where: { id: admin.id } })).toEqual(migrated);
    const audits = await db.auditEvent.findMany({ where: { organizationId } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ subjectId: admin.id, data: { added: ['departureorder.manage'] } });
  });
});
