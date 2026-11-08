import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('migration des grades hiérarchiques ACL', () => {
  const migration = readFileSync(
    resolve(
      process.cwd(),
      'prisma/migrations/20260730120000_acl_hierarchical_grades/migration.sql',
    ),
    'utf8',
  );

  it('préserve les rôles historiques comme responsabilités APP', () => {
    expect(migration).toContain(
      'CREATE TYPE "AclRoleKind" AS ENUM (\'GRADE\', \'APP\')',
    );
    expect(migration).toContain(
      '"kind" "AclRoleKind" NOT NULL DEFAULT \'APP\'',
    );
    expect(migration).toContain('"level" INTEGER NOT NULL DEFAULT 0');
  });

  it('ne reclasse que les profils système Employé et Manager', () => {
    expect(migration).toContain('"kind" = \'GRADE\'');
    expect(migration).toContain('WHEN 100 THEN 50');
    expect(migration).toContain('WHEN 200 THEN 10');
    expect(migration).toContain('WHERE "isSystem" = TRUE');
    expect(migration).toContain('"sortOrder" IN (100, 200)');
  });

  it('refuse un niveau négatif et indexe la classification tenant', () => {
    expect(migration).toContain('CHECK ("level" >= 0)');
    expect(migration).toContain(
      'ON "AclRole"("organizationId", "kind", "level")',
    );
  });
});
