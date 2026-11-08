/**
 * Suivi des exécutions des tâches planifiées (lot 17, suite du constat X4).
 *
 * Chaque tâche lancée par un minuteur passe son travail à runTrackedJob :
 * scripts/run-accrual.ts, run-attendance-reminders.ts, run-email-outbox.ts,
 * run-offboarding-sweep.ts, run-projection-alerts.ts, run-reminders.ts,
 * run-retention.ts et close-year.ts (clôture annuelle). Une ligne JobRun
 * « en cours » est posée au départ, puis complétée par l'état final, un
 * résumé (compteurs seulement) et un code d'erreur technique.
 *
 * L'écriture du suivi ne fait jamais échouer la tâche et ne masque jamais son
 * code de sortie : base indisponible ou table absente, l'échec d'écriture est
 * journalisé (sans message ni identifiant de connexion) et la tâche continue.
 */
import { db } from '../../src/server/db';
import type { PrismaClient } from '../../src/generated/prisma/client';
import { JOB_ITEM_FAILURES, jobErrorCode, sanitizeJobSummary } from '../../src/server/domain/job-runs';
import type { TrackedJobName } from '../../src/server/domain/job-schedule';

export interface JobOutcome {
  /** Compteurs de l'exécution ; toute autre valeur est écartée. */
  summary?: Record<string, number>;
  /** Terminée sans exception, mais avec des éléments en échec. */
  failed?: boolean;
}

export interface TrackOptions {
  client?: Pick<PrismaClient, 'jobRun'>;
  clock?: () => Date;
  /** Journal de l'exception levée par la tâche (par défaut : l'erreur entière). */
  logError?: (error: unknown) => void;
  /** Journal d'un échec d'écriture du suivi. */
  logTracking?: (line: string) => void;
}

export interface TrackedResult {
  status: 'SUCCEEDED' | 'FAILED';
  exitCode: 0 | 1;
}

export async function trackJobRun(
  job: TrackedJobName,
  work: () => Promise<JobOutcome>,
  options: TrackOptions = {},
): Promise<TrackedResult> {
  const clock = options.clock ?? (() => new Date());
  const logTracking = options.logTracking ?? ((line: string) => console.error(line));
  const client = () => options.client ?? db;
  const trackingFailed = (step: 'start' | 'finish', error: unknown) => {
    logTracking(JSON.stringify({ job: 'job.run', task: job, step, error: 'job_run_write_failed', code: jobErrorCode(error) }));
  };

  const startedAt = clock();
  let runId: string | null = null;
  try {
    runId = (await client().jobRun.create({ data: { job, startedAt }, select: { id: true } })).id;
  } catch (error) {
    trackingFailed('start', error);
  }

  let status: TrackedResult['status'];
  let summary: Record<string, number> = {};
  let errorCode: string | null = null;
  try {
    const outcome = await work();
    summary = sanitizeJobSummary(outcome.summary ?? {});
    status = outcome.failed ? 'FAILED' : 'SUCCEEDED';
    if (outcome.failed) errorCode = JOB_ITEM_FAILURES;
  } catch (error) {
    (options.logError ?? ((value: unknown) => console.error(value)))(error);
    status = 'FAILED';
    errorCode = jobErrorCode(error);
  }

  const data = { status, finishedAt: clock(), summary, errorCode };
  try {
    if (runId) await client().jobRun.update({ where: { id: runId }, data, select: { id: true } });
    // Départ non enregistré (base revenue entre-temps) : une ligne complète.
    else await client().jobRun.create({ data: { job, startedAt, ...data }, select: { id: true } });
  } catch (error) {
    trackingFailed('finish', error);
  }
  return { status, exitCode: status === 'FAILED' ? 1 : 0 };
}

/** trackJobRun pour un script : un échec rend un code de sortie non nul, jamais l'inverse. */
export async function runTrackedJob(
  job: TrackedJobName,
  work: () => Promise<JobOutcome>,
  options: TrackOptions = {},
): Promise<void> {
  const { exitCode } = await trackJobRun(job, work, options);
  if (exitCode) process.exitCode = exitCode;
}
