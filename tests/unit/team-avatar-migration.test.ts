import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (relativePath: string) => readFileSync(
  resolve(process.cwd(), relativePath),
  'utf8',
);

describe('migration avatar d’équipe', () => {
  const schema = read('prisma/schema.prisma');
  const migration = read(
    'prisma/migrations/20260730180000_team_avatar/migration.sql',
  );

  it('conserve le contrat stable du modèle Team', () => {
    expect(schema).toMatch(/enum AvatarKind\s*\{\s*EMOJI\s+IMAGE\s*\}/);
    expect(schema).toMatch(/avatarKind\s+AvatarKind\s+@default\(EMOJI\)/);
    expect(schema).toMatch(/avatarValue\s+String\?/);
    expect(schema).toMatch(/avatarZoom\s+Float\s+@default\(1\)/);
    expect(schema).toMatch(/avatarOffsetX\s+Int\s+@default\(0\)/);
    expect(schema).toMatch(/avatarOffsetY\s+Int\s+@default\(0\)/);
  });

  it('borne le cadrage en base et reste strictement additive', () => {
    expect(migration).toContain('"avatarZoom" BETWEEN 0.7 AND 2.5');
    expect(migration).toContain('"avatarOffsetX" BETWEEN -100 AND 100');
    expect(migration).toContain('"avatarOffsetY" BETWEEN -100 AND 100');
    expect(migration).not.toMatch(/\b(?:DELETE|TRUNCATE|DROP TABLE)\b/i);
  });

  it('répartit les emojis par tenant sans hasard non reproductible', () => {
    const emojiRows = migration.match(/'[^']+'/g) ?? [];
    expect(emojiRows.length).toBeGreaterThanOrEqual(48);
    expect(migration).toContain('PARTITION BY team."organizationId"');
    expect(migration).toContain('ORDER BY MD5(team.id)');
    expect(migration).toContain('WHERE team."avatarValue" IS NULL');
  });
});
