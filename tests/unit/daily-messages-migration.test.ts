import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('migration des messages du jour par équipe', () => {
  const migration = readFileSync(
    resolve(
      process.cwd(),
      'prisma/migrations/20260730140000_team_daily_messages/migration.sql',
    ),
    'utf8',
  );

  it('sépare le catalogue tenant de la configuration unique de chaque équipe', () => {
    expect(migration).toContain('CREATE TABLE "DailyMessage"');
    expect(migration).toContain('CREATE TABLE "DailyMessageConfig"');
    expect(migration).toContain('"organizationId" TEXT NOT NULL');
    expect(migration).toContain('"teamId" TEXT');
    expect(migration).toContain('"DailyMessageConfig_teamId_key"');
    expect(migration).toContain('FOREIGN KEY ("organizationId")');
  });

  it('amorce un catalogue culturel varié mais modifiable en base', () => {
    for (const culture of ['Francophone', 'Japonaise', 'Chinoise', 'Bamiléké']) {
      expect(migration).toContain(`'${culture}'`);
    }
    expect(migration).toContain("'Cameroun'");
    expect(migration).toContain("'Humour adulte'");
    expect(migration).toContain('FROM "Organization" org');
  });

  it('accorde le périmètre équipe au Manager et le périmètre tenant à Administration', () => {
    expect(migration).toContain('"daily-message.manage.team"');
    expect(migration).toContain('"daily-message.manage.all"');
    expect(migration).toContain('"sortOrder" = 100');
    expect(migration).toContain('"sortOrder" = 0');
  });
});
