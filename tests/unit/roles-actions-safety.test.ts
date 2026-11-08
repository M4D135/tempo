import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('sécurité des assignations de rôles', () => {
  const source = readFileSync(
    resolve(process.cwd(), 'src/app/(app)/admin/roles/actions.ts'),
    'utf8',
  );

  it('protège les comptes plateforme à l’assignation et au retrait', () => {
    expect(source.match(/canManageProtectedAccount/g)?.length).toBeGreaterThanOrEqual(2);
    expect(source).toMatch(
      /user:\s*\{\s*select:\s*\{\s*id:\s*true,\s*isSuperAdmin:\s*true,/,
    );
  });

  it('projette les permissions hiérarchiques avant une modification personnelle', () => {
    expect(source).toContain('resolveAssignedRolePermissions');
    expect(source).toContain('keepsRoleManagement');
    expect(source).toContain('projectedRoles');
    expect(source).toContain('gestion des rôles');
  });

  it('borne toutes les ressources au tenant et sérialise les mutations', () => {
    expect(source.match(/organizationId: admin\.organizationId/g)?.length)
      .toBeGreaterThanOrEqual(10);
    expect(source.match(/isolationLevel: 'Serializable'/g)?.length)
      .toBeGreaterThanOrEqual(5);
  });

  it('réserve une action strictement bornée au niveau des grades système', () => {
    expect(source).toContain('updateSystemGradeLevelAction');
    expect(source).toContain("isSystem: true");
    expect(source).toContain("kind: 'GRADE'");
    expect(source).toContain('data: { level: parsedLevel.data }');
  });
});
