// Constat X2 : garde de porte. Une migration nouvelle reste additive, sauf
// marqueur explicite ; les migrations déjà appliquées en PROD sont ignorées.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkMigrations, destructiveStatements } from '../../scripts/check-migrations.mjs';

describe('migrations additives', () => {
  let dir = '';
  const migration = (name: string, sql: string) => { mkdirSync(join(dir, name)); writeFileSync(join(dir, name, 'migration.sql'), sql); };
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('reconnaît suppressions, renommages, SET NOT NULL et colonnes obligatoires sans défaut', () => {
    expect(destructiveStatements('ALTER TABLE "A" DROP COLUMN "b";')).toHaveLength(1);
    expect(destructiveStatements('ALTER TABLE "A" RENAME COLUMN "b" TO "c";')).toHaveLength(1);
    expect(destructiveStatements('ALTER TABLE "A" ALTER COLUMN "b" SET NOT NULL;')).toHaveLength(1);
    expect(destructiveStatements('ALTER TABLE "A" ADD COLUMN "b" TEXT NOT NULL;')).toHaveLength(1);
    expect(destructiveStatements('ALTER TABLE "A" ADD COLUMN "b" TEXT NOT NULL DEFAULT \'x\';')).toEqual([]);
    expect(destructiveStatements('ALTER TABLE "A" ADD COLUMN "b" TEXT; ALTER TABLE "A" ALTER COLUMN "c" DROP NOT NULL; ALTER TABLE "A" ALTER COLUMN "d" DROP DEFAULT;')).toEqual([]);
    expect(destructiveStatements('-- DROP TABLE "A";\nCREATE INDEX "i" ON "A"("b");')).toEqual([]);
  });

  it('distingue les colonnes des CHECK et conserve une garde par colonne dans un ALTER composé', () => {
    expect(destructiveStatements('ALTER TABLE "A" ADD COLUMN "reason" TEXT, ADD COLUMN "at" TIMESTAMP(3), ADD CONSTRAINT "valid" CHECK ((reason IS NULL AND at IS NULL) OR (reason IS NOT NULL AND at IS NOT NULL));')).toEqual([]);
    expect(destructiveStatements('ALTER TABLE "A" ADD COLUMN "b" TEXT NOT NULL, ADD COLUMN "c" TEXT DEFAULT \'x\';')).toHaveLength(1);
    expect(destructiveStatements('ALTER TABLE "A" ADD COLUMN "b" NUMERIC(8, 2) NOT NULL DEFAULT 0, ADD COLUMN "c" TEXT;')).toEqual([]);
    expect(destructiveStatements('ALTER TABLE "A" ADD COLUMN "b" TEXT NOT NULL CHECK (b <> \'DEFAULT\');')).toHaveLength(1);
    expect(destructiveStatements('ALTER TABLE "A" ADD COLUMN "b" TEXT CHECK (b IS NOT NULL OR true);')).toEqual([]);
    expect(destructiveStatements('ALTER TABLE "A" ADD COLUMN "b" TEXT, ALTER COLUMN "c" SET NOT NULL;')).toHaveLength(1);
  });

  it('n’examine que les migrations nouvelles et respecte le marqueur explicite', () => {
    dir = mkdtempSync(join(tmpdir(), 'tempo-migrations-'));
    migration('20200101000000_ancienne', 'ALTER TABLE "A" DROP COLUMN "b";');
    migration('20300101000000_additive', 'ALTER TABLE "A" ADD COLUMN "c" TEXT;');
    migration('20300102000000_destructive', 'ALTER TABLE "A" DROP COLUMN "d";');
    migration('20300103000000_assumee', '-- tempo:migration-destructive décision du 03/10, colonne jamais lue\nALTER TABLE "A" DROP COLUMN "e";');
    const problems = checkMigrations(dir, new Set(['20200101000000_ancienne']));
    expect(problems.map((problem: { name: string }) => problem.name)).toEqual(['20300102000000_destructive']);
  });

  it('accepte les migrations nouvelles de cette branche', () => {
    const fresh = ['20261004210000_shift_swap_invalidation', '20261002100000_balance_carryover_out', '20261002100100_retention_operations_attendance_indexes', '20261003120000_strip_sso_from_period_audit', '20261003130000_attendance_correction_withdrawn', '20261003140000_shift_handover_withdrawal'];
    const problems = checkMigrations('prisma/migrations', new Set()).filter((problem: { name: string }) => fresh.includes(problem.name));
    expect(problems).toEqual([]);
  });
});
