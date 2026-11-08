import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_DAILY_MESSAGES } from '@/server/domain/tenant-template';

const migration = readFileSync(
  resolve(
    process.cwd(),
    'prisma/migrations/20260730160000_daily_message_catalog/migration.sql',
  ),
  'utf8',
);

describe('bibliothèque initiale des messages du jour', () => {
  it('fournit au moins 60 contenus uniques aux nouveaux tenants', () => {
    expect(DEFAULT_DAILY_MESSAGES.length).toBeGreaterThanOrEqual(60);
    const normalizedTexts = DEFAULT_DAILY_MESSAGES.map((message) => (
      message.text.trim().toLocaleLowerCase('fr-FR')
    ));
    expect(new Set(normalizedTexts).size).toBe(normalizedTexts.length);
  });

  it('offre des critères réellement variés et des métadonnées complètes', () => {
    const countries = new Set(
      DEFAULT_DAILY_MESSAGES
        .map((message) => message.country)
        .filter((value): value is string => value !== null),
    );
    const cultures = new Set(DEFAULT_DAILY_MESSAGES.map((message) => message.culture));
    const themes = new Set(DEFAULT_DAILY_MESSAGES.map((message) => message.theme));
    const tones = new Set(DEFAULT_DAILY_MESSAGES.map((message) => message.tone));

    expect(countries.size).toBeGreaterThanOrEqual(15);
    expect(cultures.size).toBeGreaterThanOrEqual(15);
    expect(themes.size).toBeGreaterThanOrEqual(20);
    expect(tones.size).toBeGreaterThanOrEqual(6);
    expect(DEFAULT_DAILY_MESSAGES.every((message) => (
      message.text.length <= 500
      && message.theme.length <= 80
      && message.tone.length <= 80
      && message.source.length > 0
    ))).toBe(true);
  });

  it('n’embarque aucune marque, franchise ou donnée client', () => {
    const serialized = JSON.stringify(DEFAULT_DAILY_MESSAGES);
    expect(serialized).not.toMatch(
      /Estrasse|SAUGE|Star Wars|Disney|Stitch|Nintendo|Mario|Pokémon|Marvel|Harry Potter/i,
    );
  });
});

describe('backfill du catalogue pour les tenants existants', () => {
  it('ajoute assez de lignes pour porter le socle existant au-dessus de 60', () => {
    const rows = [...migration.matchAll(
      /^\s+\((\d+),\s*'[a-z0-9_]+'/gm,
    )];
    expect(rows.length).toBeGreaterThanOrEqual(52);
  });

  it('est idempotent, tenant-safe et strictement additif', () => {
    expect(migration).toContain('FROM "Organization" org');
    expect(migration).toContain("MD5(org.id || ':library:' || seed.library_key)");
    expect(migration).toContain(
      'existing."organizationId" = org.id',
    );
    expect(migration).toContain(
      'LOWER(BTRIM(existing.text)) = LOWER(BTRIM(seed.text))',
    );
    expect(migration).toContain('ON CONFLICT ("id") DO NOTHING');
    expect(migration).not.toMatch(/\bUPDATE\s+"DailyMessage"/);
    expect(migration).not.toMatch(/\bDELETE\s+FROM\s+"DailyMessage"/);
  });
});
