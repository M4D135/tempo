import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('migration de visibilité de tous les calendriers', () => {
  it('ajoute seulement calendar.view.all aux quatre profils système', () => {
    const migration = readFileSync(
      resolve(
        process.cwd(),
        'prisma/migrations/20260730200000_calendar_all_teams_default/migration.sql',
      ),
      'utf8',
    );

    expect(migration).toContain('\'["calendar.view.all"]\'::jsonb');
    expect(migration).toContain('"sortOrder" IN (0, 100, 200, 300)');
    expect(migration).toContain('"isSystem" = TRUE');
    expect(migration).not.toMatch(/WHERE[\s\S]*"isSystem"\s*=\s*FALSE/);
    expect(migration).not.toContain('DELETE FROM');
  });
});
