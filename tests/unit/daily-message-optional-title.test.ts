import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const migration = readFileSync(
  resolve(
    process.cwd(),
    'prisma/migrations/20260730190000_daily_message_optional_title/migration.sql',
  ),
  'utf8',
);

describe('titre facultatif du message du jour', () => {
  it('rend la colonne nullable et retire son ancien défaut', () => {
    expect(migration).toContain('ALTER COLUMN "label" DROP NOT NULL');
    expect(migration).toContain('ALTER COLUMN "label" DROP DEFAULT');
    expect(migration).toContain('"label" IS NULL');
  });

  it('préserve toutes les configurations et tous les messages existants', () => {
    expect(migration).not.toMatch(/\b(?:DELETE|TRUNCATE|UPDATE)\b/i);
    expect(migration).not.toMatch(/\bDROP\s+(?:TABLE|COLUMN)\b/i);
  });
});
