import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('éditeur utilisateur et rôle legacy', () => {
  it('n’infère le rôle legacy que pour une organisation sans ACL', () => {
    const page = readFileSync(
      resolve(process.cwd(), 'src/app/(app)/admin/utilisateurs/page.tsx'),
      'utf8',
    );
    const actions = readFileSync(
      resolve(process.cwd(), 'src/app/(app)/admin/actions.ts'),
      'utf8',
    );

    expect(page).toContain("systemRoleCount === 0 ? [u.role] : []");
    expect(actions).toContain('target.organization._count.aclRoles === 0');
    expect(actions).not.toContain(
      "target.roleAssignments.length === 0 && target.role === 'ADMIN');",
    );
  });

  it('préserve les responsabilités Manager et réinitialise le formulaire au changement de compte', () => {
    const actions = readFileSync(
      resolve(process.cwd(), 'src/app/(app)/admin/actions.ts'),
      'utf8',
    );
    const manager = readFileSync(
      resolve(process.cwd(), 'src/app/(app)/admin/utilisateurs/user-manager.tsx'),
      'utf8',
    );

    expect(actions).toContain('managedTeams: true');
    expect(actions).toContain('reports: true');
    expect(actions).toContain('teamRuleEditorAssignments');
    expect(actions).toContain('keepsManagerCapability');
    expect(actions).toContain('resolveAssignedRolePermissions');
    expect(actions).toContain(
      'Réattribuez d’abord les responsabilités d’équipe, de suppléance et hiérarchiques avant de retirer le profil Manager.',
    );
    expect(manager).toContain("key={editing === 'new' ? 'new' : editing.id}");
  });

  it('aligne le hub et le script de synchronisation sur les ACL du tenant', () => {
    const surfaces = readFileSync(
      resolve(process.cwd(), 'src/components/admin-surfaces.tsx'),
      'utf8',
    );
    const syncManagers = readFileSync(
      resolve(process.cwd(), 'scripts/sync-managers.ts'),
      'utf8',
    );

    // La définition des tuiles vit dans le module partagé (hub + pilotage).
    expect(surfaces).toContain(
      "required: ['user.manage', 'role.manage'], requireAll: true",
    );
    expect(syncManagers).toContain('select: { organizationId: true }');
    expect(syncManagers).toContain(
      'assignment.role.organizationId === u.organizationId',
    );
  });
});
