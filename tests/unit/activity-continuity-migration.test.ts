import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('migration des règles de continuité', () => {
  const source = readFileSync(
    resolve(
      process.cwd(),
      'prisma/migrations/20260730090000_activity_continuity_rules/migration.sql',
    ),
    'utf8',
  );

  it('conserve les anciens seuils en nombre de personnes', () => {
    expect(source).toContain(
      '"coverageThresholdType" "CoverageThresholdType" NOT NULL DEFAULT \'ABSOLUTE\'',
    );
    expect(source).toContain('"minimumAvailablePercent" INTEGER NOT NULL DEFAULT 0');
  });

  it('accorde les nouvelles capacités uniquement au profil système Manager', () => {
    expect(source).toContain('"coverage.rule.manage.assigned"');
    expect(source).toContain('"request.record.team"');
    expect(source).toContain('AND "sortOrder" = 100');
    expect(source).not.toContain('AND "sortOrder" = 0');
  });
});
