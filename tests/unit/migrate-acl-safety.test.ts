import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('migration ACL et privilège plateforme', () => {
  it('ne promeut jamais un administrateur tenant en super-admin', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'scripts/migrate-acl.ts'),
      'utf8',
    );

    expect(source).not.toMatch(/data\s*:\s*\{\s*isSuperAdmin\s*:\s*true/);
    expect(source).not.toMatch(/isSuperAdmin\s*:\s*true/);
    expect(source).toContain('ne doit JAMAIS être');
  });

  it('préserve les rôles existants et ne backfille que les comptes sans assignation', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'scripts/migrate-acl.ts'),
      'utf8',
    );

    expect(source).not.toContain('db.aclRole.update');
    expect(source).toContain('Une valeur');
    expect(source).toContain('administrée doit rester souveraine');
    expect(source).toContain('where: { role: { organizationId: org.id } }');
    expect(source).toContain('if (u._count.roleAssignments > 0)');
    expect(source).toContain('managedTeams: { some: { organizationId: org.id } }');
    expect(source).toContain('reports: { some: { organizationId: org.id } }');
  });

  it('applique la séparation Administration / Manager en migration one-shot', () => {
    const source = readFileSync(
      resolve(
        process.cwd(),
        'prisma/migrations/20260728211500_acl_assignments_authoritative/migration.sql',
      ),
      'utf8',
    );

    expect(source).toContain("- 'request.approve.team'");
    expect(source).toContain("- 'projection.view.team'");
    expect(source).toContain('WHERE "permissions" @> \'["import.run"]\'::jsonb');
    expect(source).toContain('manager_role."sortOrder" = 100');
    expect(source).toContain('existing_role."organizationId" = u."organizationId"');
    expect(source).toContain('"request.approve.team", "projection.view.team"');
    expect(source).toContain('ON CONFLICT ("userId", "roleId") DO NOTHING');
  });
});
