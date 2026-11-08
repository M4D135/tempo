import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_SURFACE_PERMISSIONS,
  ALL_PERMISSIONS,
  PERMISSION_GROUPS,
} from '@/server/acl/permissions';
import { defaultPermissionsForRole } from '@/server/acl/profiles';

const ROOT = process.cwd();

function sourceFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(absolute);
    return /\.(?:ts|tsx|js|jsx)$/.test(entry.name) ? [absolute] : [];
  });
}

describe('retrait de la surface d’import client', () => {
  it('ne livre plus aucune page, action, route API, modèle ou service d’import', () => {
    const retiredPaths = [
      'src/app/(app)/admin/imports/page.tsx',
      'src/app/(app)/admin/imports/actions.ts',
      'src/app/(app)/admin/imports/import-wizard.tsx',
      'src/app/api/v1/imports/modele/route.ts',
      'src/server/services/import.ts',
      'docs/excel-import.md',
      'prisma/seed-sauge-2026.ts',
    ];

    for (const retiredPath of retiredPaths) {
      expect(existsSync(path.join(ROOT, retiredPath)), retiredPath).toBe(false);
    }
  });

  it('ne conserve aucun lien ni appel vers l’ancienne surface', () => {
    const files = [
      ...sourceFiles(path.join(ROOT, 'src/app')),
      ...sourceFiles(path.join(ROOT, 'src/components')),
      path.join(ROOT, 'README.md'),
      path.join(ROOT, 'package.json'),
    ];
    const forbidden = [
      '/admin/imports',
      '/api/v1/imports',
      'runImport',
      'importFileAction',
      'docs/excel-import.md',
      'db:seed:sauge-2026',
      'seed-sauge-2026.ts',
    ];

    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const token of forbidden) {
        expect(source, `${path.relative(ROOT, file)} contient encore ${token}`).not.toContain(token);
      }
    }
  });

  it('retire aussi la permission fantôme du catalogue, des groupes et profils', () => {
    expect(ALL_PERMISSIONS).not.toContain('import.run');
    expect(ADMIN_SURFACE_PERMISSIONS).not.toContain('import.run');
    expect(PERMISSION_GROUPS.flatMap((group) => group.permissions)).not.toContain('import.run');
    expect(defaultPermissionsForRole('ADMIN')).not.toContain('import.run');
  });
});
