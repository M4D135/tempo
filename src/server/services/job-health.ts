// Chargeur du bandeau de supervision des tâches planifiées (lot 17, suite du
// constat X4).
//
// JobRun est une table de la plateforme, pas d'une organisation : les tâches
// bouclent sur toutes les organisations et leurs compteurs sont agrégés. Le
// bandeau est donc réservé aux superadministrateurs (isSuperAdmin), qui
// exploitent la plateforme ; un administrateur d'organisation n'y voit rien
// des autres organisations.

import type { PrismaClient } from '@/generated/prisma/client';
import { formatInstant } from '@/lib/format-instant';
import { logger } from '@/lib/logger';
import { db } from '@/server/db';
import {
  assessJobHealth, describeJobAlert, jobErrorCode, parseDisabledJobs, type JobAlertText, type JobRunSnapshot,
} from '@/server/domain/job-runs';
import { DEFAULT_OFF_JOBS, TRACKED_JOBS, type TrackedJobName } from '@/server/domain/job-schedule';
import { readTimerStates, systemdTaskControlAvailable } from './scheduled-tasks';

export interface JobHealthBanner {
  alerts: JobAlertText[];
  /** Lecture impossible : le bandeau le dit au lieu de se taire. */
  unavailable: boolean;
}

type Client = Pick<PrismaClient, 'jobRun'>;

async function snapshot(client: Client, job: TrackedJobName, now: Date): Promise<JobRunSnapshot | null> {
  const latest = await client.jobRun.findFirst({
    where: { job, startedAt: { lte: now } },
    orderBy: { startedAt: 'desc' },
    select: { status: true, startedAt: true, errorCode: true },
  });
  if (!latest) return null;
  if (latest.status !== 'FAILED') return { latest };
  // « Depuis quand » : premier échec qui suit le dernier succès.
  const lastSuccess = await client.jobRun.findFirst({
    where: { job, status: 'SUCCEEDED', startedAt: { lte: latest.startedAt } },
    orderBy: { startedAt: 'desc' },
    select: { startedAt: true },
  });
  const firstFailure = await client.jobRun.findFirst({
    where: { job, status: 'FAILED', startedAt: { gt: lastSuccess?.startedAt ?? new Date(0), lte: latest.startedAt } },
    orderBy: { startedAt: 'asc' },
    select: { startedAt: true },
  });
  return { latest, failingSince: firstFailure?.startedAt ?? latest.startedAt };
}

/** null : rien à montrer à cette personne (pas superadministratrice). */
export async function loadJobHealthBanner(
  viewer: { isSuperAdmin: boolean; timezone: string },
  options: { now?: Date; client?: Client } = {},
): Promise<JobHealthBanner | null> {
  if (!viewer.isSuperAdmin) return null;
  const client = options.client ?? db;
  const now = options.now ?? new Date();
  try {
    const disabledJobs = systemdTaskControlAvailable()
      ? (await readTimerStates()).filter((task) => task.available && !task.enabled && !task.active)
        .map((task) => task.job).filter((job): job is TrackedJobName => (TRACKED_JOBS as readonly string[]).includes(job))
      : [...new Set<TrackedJobName>([...parseDisabledJobs(process.env.TEMPO_DISABLED_JOBS), ...DEFAULT_OFF_JOBS])];
    const oldest = await client.jobRun.findFirst({ orderBy: { startedAt: 'asc' }, select: { startedAt: true } });
    // Table vide : installation neuve ou suivi pas encore démarré, rien à juger.
    if (!oldest) return { alerts: [], unavailable: false };
    const snapshots = await Promise.all(TRACKED_JOBS.map(async (job) => [job, await snapshot(client, job, now)] as const));
    const runs: Partial<Record<TrackedJobName, JobRunSnapshot>> = {};
    for (const [job, value] of snapshots) if (value) runs[job] = value;
    const alerts = assessJobHealth({ now, monitoringSince: oldest.startedAt, runs, disabledJobs });
    return { alerts: alerts.map((alert) => describeJobAlert(alert, (value) => formatInstant(value, viewer.timezone, 'long'))), unavailable: false };
  } catch (error) {
    logger.warn({ code: jobErrorCode(error) }, 'job_health.unavailable');
    return { alerts: [], unavailable: true };
  }
}
