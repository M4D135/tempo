// Lot 17 (suite du constat X4) : chaque tâche planifiée écrit son exécution
// dans JobRun. L'écriture du suivi ne fait jamais échouer la tâche et ne
// masque jamais son code de sortie, même base indisponible.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { SerializedPrismaPg } from '@/server/prisma-pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { JOB_SCHEDULES, TRACKED_JOBS } from '@/server/domain/job-schedule';
import { anonymizeDevCopy } from '@/server/services/dev-anonymization';
import { runGlobalRetentionPurge } from '@/server/services/retention';
import { trackJobRun } from '../../scripts/lib/job-run';

const execute = promisify(execFile);
// Horloge propre au test : ses lignes se retrouvent et se nettoient sans
// toucher aux exécutions réelles qui partageraient la base.
const BASE = Date.UTC(2031, 0, 6, 8, 0, 0) + Math.floor(Math.random() * 1_000_000) * 1000;
let tick = 0;
const clockAt = () => { const at = new Date(BASE + (tick += 1) * 60_000); return () => at; };
const used: Date[] = [];
const fixedClock = () => { const clock = clockAt(); used.push(clock()); return clock; };

function unreachableUrl(): string {
  const url = new URL(process.env.DATABASE_URL!);
  url.port = '1'; // rien n'écoute : connexion refusée immédiatement
  return url.toString();
}

describe.skipIf(!process.env.DATABASE_URL)('suivi des exécutions des tâches planifiées', () => {
  afterAll(async () => {
    await db.jobRun.deleteMany({ where: { startedAt: { in: used } } });
  });

  it('enregistre une exécution réussie avec ses seuls compteurs', async () => {
    const clock = fixedClock();
    const result = await trackJobRun('reminders', async () => ({ summary: { sent: 2, skipped: 1, errors: 0, note: 'Léa' as never } }), { clock });
    expect(result).toEqual({ status: 'SUCCEEDED', exitCode: 0 });
    const row = await db.jobRun.findFirstOrThrow({ where: { job: 'reminders', startedAt: clock() } });
    expect(row).toMatchObject({ status: 'SUCCEEDED', finishedAt: clock(), summary: { sent: 2, skipped: 1, errors: 0 }, errorCode: null });
  });

  it('enregistre un échec par code, sans le message, et rend un code de sortie non nul', async () => {
    const clock = fixedClock();
    const logError = vi.fn();
    const result = await trackJobRun('accrual', async () => { throw new Error('Échec pour lea.martin@example.test'); }, { clock, logError });
    expect(result).toEqual({ status: 'FAILED', exitCode: 1 });
    expect(logError).toHaveBeenCalledOnce();
    const row = await db.jobRun.findFirstOrThrow({ where: { job: 'accrual', startedAt: clock() } });
    expect(row).toMatchObject({ status: 'FAILED', errorCode: 'Error', summary: {} });
    expect(row.finishedAt).not.toBeNull();
    expect(JSON.stringify(row)).not.toContain('lea.martin');

    const partialClock = fixedClock();
    const partial = await trackJobRun('offboarding-sweep', async () => ({ summary: { pending: 3, ok: 2, failed: 1 }, failed: true }), { clock: partialClock });
    expect(partial).toEqual({ status: 'FAILED', exitCode: 1 });
    expect(await db.jobRun.findFirstOrThrow({ where: { job: 'offboarding-sweep', startedAt: partialClock() } }))
      .toMatchObject({ status: 'FAILED', errorCode: 'item_failures', summary: { pending: 3, ok: 2, failed: 1 } });
  });

  it('base indisponible : la tâche tourne quand même et garde son propre code de sortie', async () => {
    const client = new PrismaClient({ adapter: new SerializedPrismaPg({ connectionString: unreachableUrl() }) });
    try {
      const logTracking = vi.fn();
      const work = vi.fn(async () => ({ summary: { sent: 1 } }));
      expect(await trackJobRun('email-outbox', work, { client, logTracking })).toEqual({ status: 'SUCCEEDED', exitCode: 0 });
      expect(work).toHaveBeenCalledOnce();
      expect(logTracking).toHaveBeenCalledTimes(2);
      // Relecture croisée : forme exacte de la ligne, pour qu'un message, une
      // pile ou l'adresse de la base ajoutés au journal fassent rougir le test.
      const target = new URL(unreachableUrl());
      const steps: unknown[] = [];
      for (const [line] of logTracking.mock.calls) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        expect(Object.keys(parsed).sort()).toEqual(['code', 'error', 'job', 'step', 'task']);
        expect(parsed).toMatchObject({ job: 'job.run', task: 'email-outbox', error: 'job_run_write_failed' });
        expect(parsed.code).toMatch(/^[A-Za-z0-9_.-]{1,60}(:[A-Za-z0-9_.-]{1,60})?$/);
        steps.push(parsed.step);
        for (const secret of [target.username, target.password, target.hostname, target.pathname.slice(1), `${target.hostname}:${target.port}`]) {
          expect(line).not.toContain(secret);
        }
      }
      expect(steps).toEqual(['start', 'finish']);
      const failing = await trackJobRun('email-outbox', async () => { throw new Error('smtp'); }, { client, logTracking: () => {}, logError: () => {} });
      expect(failing).toEqual({ status: 'FAILED', exitCode: 1 });
    } finally {
      await client.$disconnect();
    }
  });

  it('chaque script de tâche passe par le suivi et sort en erreur quand la base manque', async () => {
    const env = { ...process.env, TEMPO_ENV: 'dev', DATABASE_URL: unreachableUrl() };
    await Promise.all(TRACKED_JOBS.map(async (job) => {
      const script = JOB_SCHEDULES[job].script;
      const outcome = await execute('npx', ['tsx', script], { env }).then(() => ({ code: 0, stderr: '' }), (error: { code?: number; stderr?: string }) => ({ code: error.code, stderr: error.stderr ?? '' }));
      expect(outcome.code, script).toBe(1);
      expect(outcome.stderr, script).toContain(`"task":"${job}"`);
      expect(outcome.stderr, script).toContain('job_run_write_failed');
    }));
  }, 120_000);

  it('la tâche de rétention purge le suivi de plus de 90 jours et garde le récent', async () => {
    const day = 86_400_000;
    const now = Date.now();
    const old = await db.jobRun.create({ data: { job: 'retention', status: 'SUCCEEDED', startedAt: new Date(now - 91 * day), finishedAt: new Date(now - 91 * day) } });
    const recent = await db.jobRun.create({ data: { job: 'retention', status: 'SUCCEEDED', startedAt: new Date(now - 89 * day), finishedAt: new Date(now - 89 * day) } });
    try {
      expect((await runGlobalRetentionPurge({ dryRun: true })).purged.jobRuns).toBeGreaterThanOrEqual(1);
      expect(await db.jobRun.count({ where: { id: old.id } })).toBe(1);
      await runGlobalRetentionPurge();
      expect(await db.jobRun.count({ where: { id: old.id } })).toBe(0);
      expect(await db.jobRun.count({ where: { id: recent.id } })).toBe(1);
    } finally {
      await db.jobRun.deleteMany({ where: { id: { in: [old.id, recent.id] } } });
    }
  });

  it('la copie DEV oublie le suivi de PROD, où seules tournent les tâches', async () => {
    // Transaction annulée : l'anonymisation ne laisse aucune trace dans la base de test.
    const rollback = new Error('rollback');
    await db.$transaction(async (tx) => {
      await tx.jobRun.create({ data: { job: 'accrual', status: 'FAILED', errorCode: 'item_failures' } });
      await anonymizeDevCopy(tx, { devPasswordHash: 'hash-dev' });
      expect(await tx.jobRun.count()).toBe(0);
      throw rollback;
    }, { timeout: 60_000 }).catch((error: unknown) => { if (error !== rollback) throw error; });
  });

  it('ne compte pas une simulation ni une option refusée comme une exécution', async () => {
    const env = { ...process.env, TEMPO_ENV: 'dev', DATABASE_URL: unreachableUrl() };
    for (const args of [['--dry-run'], ['--dryrun']]) {
      const outcome = await execute('npx', ['tsx', 'scripts/run-retention.ts', ...args], { env }).then(() => ({ code: 0, stderr: '' }), (error: { code?: number; stderr?: string }) => ({ code: error.code, stderr: error.stderr ?? '' }));
      expect(outcome.code, args.join(' ')).toBe(1);
      expect(outcome.stderr, args.join(' ')).not.toContain('job_run_write_failed');
    }
  }, 60_000);
});
