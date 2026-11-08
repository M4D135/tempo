import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_DAILY_MESSAGES_ENABLED } from '@/server/domain/tenant-template';

const readProjectFile = (path: string) => readFileSync(
  resolve(process.cwd(), path),
  'utf8',
);

const migration = readProjectFile(
  'prisma/migrations/20260730170000_daily_messages_feature_switch/migration.sql',
);

describe('interrupteur tenant des messages du jour', () => {
  it('reste désactivé par défaut pour les tenants nouveaux et existants', () => {
    expect(DEFAULT_DAILY_MESSAGES_ENABLED).toBe(false);
    expect(readProjectFile('prisma/schema.prisma')).toMatch(
      /dailyMessagesEnabled\s+Boolean\s+@default\(false\)/,
    );
    expect(migration).toMatch(
      /ADD COLUMN "dailyMessagesEnabled" BOOLEAN NOT NULL DEFAULT FALSE/,
    );
  });

  it('est appliqué explicitement par les deux chemins de création de tenant', () => {
    expect(readProjectFile('prisma/seed.ts')).toContain(
      'dailyMessagesEnabled: DEFAULT_DAILY_MESSAGES_ENABLED',
    );
    expect(readProjectFile('scripts/bootstrap-prod.ts')).toContain(
      'dailyMessagesEnabled: DEFAULT_DAILY_MESSAGES_ENABLED',
    );
  });

  it('ne supprime et ne modifie aucun message ou réglage existant', () => {
    expect(migration).not.toMatch(/\b(?:DELETE|TRUNCATE)\b/i);
    expect(migration).not.toMatch(/\bUPDATE\s+"DailyMessage(?:Config)?"/i);
    expect(migration).not.toMatch(/\bDROP\b/i);
  });
});
