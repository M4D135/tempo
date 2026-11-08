import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('migration des événements d’équipe configurables', () => {
  const migration = readFileSync(
    resolve(
      process.cwd(),
      'prisma/migrations/20260730130000_team_events/migration.sql',
    ),
    'utf8',
  );

  it('stocke types et rappels comme données tenant plutôt que comme catégories enum', () => {
    expect(migration).toContain('CREATE TABLE "TeamEventType"');
    expect(migration).toContain('CREATE TABLE "TeamEventReminderOption"');
    expect(migration).not.toContain('CREATE TYPE "TeamEventCategory"');
    expect(migration).toContain('"eventTypeId" TEXT NOT NULL');
    expect(migration).toContain('"reminderOptionId" TEXT');
    expect(migration).toContain('"TeamEvent_eventTypeId_fkey"');
    expect(migration).toContain('"TeamEvent_reminderOptionId_fkey"');
  });

  it('initialise des valeurs génériques de façon idempotente pour chaque tenant', () => {
    expect(migration).toContain('FROM "Organization" org');
    expect(migration.match(/ON CONFLICT \("organizationId"/g)?.length)
      .toBeGreaterThanOrEqual(2);
  });

  it('donne le god mode à Administration et borne Manager', () => {
    expect(migration).toContain('"calendar.event.manage.all"');
    expect(migration).toContain('"calendar.event.config"');
    expect(migration).toContain("- 'calendar.event.manage.all'");
    expect(migration).toContain("- 'calendar.event.config'");
    expect(migration).toContain('"sortOrder" = 0');
    expect(migration).toContain('"sortOrder" = 100');
  });
});
