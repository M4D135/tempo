// Santé des tâches planifiées (lot 17, suite du constat X4).
//
// Règles pures : à partir de la dernière exécution de chaque tâche suivie,
// dire laquelle a échoué, s'est interrompue ou n'a pas tourné à l'heure
// prévue. Le suivi est global à la plateforme (chaque tâche boucle sur toutes
// les organisations) : résumé et code d'erreur ne portent que des compteurs et
// des codes techniques, jamais de donnée personnelle ni de message libre.

import {
  JOB_SCHEDULES, TRACKED_JOBS, isTrackedJob, parseOnCalendar, previousOccurrence, type TrackedJobName,
} from '@/server/domain/job-schedule';

/** Conservation des lignes JobRun, purgées par la tâche de rétention. */
export const JOB_RUN_RETENTION_DAYS = 90;

/** Code d'une exécution terminée sans exception mais avec des éléments en échec. */
export const JOB_ITEM_FAILURES = 'item_failures';

export type JobRunState = 'RUNNING' | 'SUCCEEDED' | 'FAILED';

export interface JobRunSnapshot {
  latest: { status: JobRunState; startedAt: Date; errorCode: string | null } | null;
  /** Premier échec depuis le dernier succès, quand la dernière exécution a échoué. */
  failingSince?: Date | null;
}

export type JobAlert =
  | { job: TrackedJobName; kind: 'failed'; since: Date; lastAttemptAt: Date; errorCode: string | null }
  | { job: TrackedJobName; kind: 'interrupted'; since: Date }
  | { job: TrackedJobName; kind: 'late'; expectedAt: Date; lastStartedAt: Date | null };

// Une exécution lancée une minute avant l'heure prévue (horloge, délai
// aléatoire nul) compte pour ce créneau.
const START_TOLERANCE_MS = 60_000;
// Au-delà de TimeoutStartSec, systemd a tué le processus : une ligne restée
// « en cours » dix minutes plus tard ne se terminera plus.
const INTERRUPTED_MARGIN_MS = 10 * 60_000;

/** Configuration serveur explicite ; une faute ne doit jamais masquer un job. */
export function parseDisabledJobs(value: string | undefined): TrackedJobName[] {
  if (!value?.trim()) return [];
  const names = value.split(',').map((name) => name.trim());
  if (!names.every(isTrackedJob)) throw new Error('TEMPO_DISABLED_JOBS invalide.');
  return [...new Set(names)];
}

/**
 * Alertes à afficher. `monitoringSince` est la plus ancienne exécution
 * enregistrée, toutes tâches confondues : table vide (installation neuve)
 * → aucune alerte ; créneau prévu avant le début du suivi → pas de retard,
 * puisque rien ne pouvait encore l'enregistrer.
 */
export function assessJobHealth(input: {
  now: Date;
  monitoringSince: Date | null;
  runs: Partial<Record<TrackedJobName, JobRunSnapshot>>;
  disabledJobs?: readonly TrackedJobName[];
}): JobAlert[] {
  const { now, monitoringSince } = input;
  if (!monitoringSince) return [];
  const problems: JobAlert[] = [];
  const lateness: JobAlert[] = [];
  for (const job of TRACKED_JOBS) {
    const schedule = JOB_SCHEDULES[job];
    const snapshot = input.runs[job];
    const latest = snapshot?.latest ?? null;
    if (latest?.status === 'FAILED') {
      problems.push({ job, kind: 'failed', since: snapshot?.failingSince ?? latest.startedAt, lastAttemptAt: latest.startedAt, errorCode: latest.errorCode });
      continue;
    }
    if (latest?.status === 'RUNNING') {
      if (now.getTime() - latest.startedAt.getTime() > schedule.timeoutMinutes * 60_000 + INTERRUPTED_MARGIN_MS) {
        problems.push({ job, kind: 'interrupted', since: latest.startedAt });
      }
      continue;
    }
    if (input.disabledJobs?.includes(job)) continue;
    const expectedAt = previousOccurrence(parseOnCalendar(schedule.onCalendar), new Date(now.getTime() - schedule.graceMinutes * 60_000));
    if (expectedAt.getTime() < monitoringSince.getTime()) continue;
    if (latest && latest.startedAt.getTime() >= expectedAt.getTime() - START_TOLERANCE_MS) continue;
    lateness.push({ job, kind: 'late', expectedAt, lastStartedAt: latest?.startedAt ?? null });
  }
  return [...problems, ...lateness];
}

export interface JobAlertText {
  job: TrackedJobName;
  severity: 'danger' | 'warning';
  title: string;
  detail: string;
  action: string;
}

/** Quelle tâche, depuis quand, et quoi faire. Aucune affirmation de conformité. */
export function describeJobAlert(alert: JobAlert, formatInstant: (value: Date) => string): JobAlertText {
  const { label, unit } = JOB_SCHEDULES[alert.job];
  // Le titre nomme la tâche : l'état s'accorde avec « tâche », pas avec un
  // libellé masculin ou pluriel (« Rappels quotidiens », « Balayage des départs »).
  const task = `Tâche « ${label} »`;
  const service = `${unit}.service`;
  const restart = `Consultez ~/apps/tempo/shared/log/${unit}.log et l’état de l’unité (systemctl --user status ${service}), corrigez la cause, puis relancez-la (systemctl --user start ${service}).`;
  switch (alert.kind) {
    case 'failed':
      return {
        job: alert.job, severity: 'danger', title: `${task} : en échec`,
        detail: `En échec depuis le ${formatInstant(alert.since)} ; dernière tentative le ${formatInstant(alert.lastAttemptAt)}${alert.errorCode ? ` (code ${alert.errorCode})` : ''}.`,
        action: restart,
      };
    case 'interrupted':
      return {
        job: alert.job, severity: 'danger', title: `${task} : interrompue`,
        detail: `Démarrée le ${formatInstant(alert.since)}, elle ne s’est jamais terminée : le processus a probablement été arrêté.`,
        action: restart,
      };
    case 'late':
      return {
        job: alert.job, severity: 'warning', title: `${task} : pas exécutée à l’heure prévue`,
        detail: `Prévue le ${formatInstant(alert.expectedAt)}, elle n’a pas tourné ${alert.lastStartedAt ? `depuis le ${formatInstant(alert.lastStartedAt)}` : 'depuis le début du suivi'}.`,
        action: `Vérifiez que son minuteur est actif (systemctl --user list-timers 'tempo-*') et que le serveur n’a pas été arrêté, puis lancez-la à la main si besoin (systemctl --user start ${service}).`,
      };
  }
}

const SUMMARY_KEY = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
const SUMMARY_MAX_KEYS = 20;
const CODE_PART = /^[A-Za-z0-9_.-]{1,60}$/;

/** Résumé d'exécution : compteurs nommés seulement, tout le reste est écarté. */
export function sanitizeJobSummary(summary: Record<string, unknown>): Record<string, number> {
  const clean: Record<string, number> = {};
  for (const [key, value] of Object.entries(summary)) {
    if (Object.keys(clean).length >= SUMMARY_MAX_KEYS) break;
    if (SUMMARY_KEY.test(key) && typeof value === 'number' && Number.isFinite(value)) clean[key] = value;
  }
  return clean;
}

/**
 * Code d'erreur d'une exception : nom de la classe et code technique s'ils
 * ont une forme de code. Jamais le message, qui peut contenir un courriel,
 * un nom ou une chaîne de connexion.
 */
export function jobErrorCode(error: unknown): string {
  const detail = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown } : {};
  const name = typeof detail.name === 'string' && CODE_PART.test(detail.name) ? detail.name : 'Error';
  const rawCode = typeof detail.code === 'string' || typeof detail.code === 'number' ? String(detail.code) : null;
  return rawCode && CODE_PART.test(rawCode) ? `${name}:${rawCode}` : name;
}
