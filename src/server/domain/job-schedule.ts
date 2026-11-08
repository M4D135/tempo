// Cadence attendue des tâches planifiées (lot 17, suite du constat X4).
//
// Une entrée par minuteur systemd du dépôt (deploy/vps/tempo-*.timer), et
// réciproquement : tests/unit/job-schedule.test.ts compare cette table aux
// fichiers d'unité (OnCalendar, délai aléatoire, durée maximale, script).
// Seules les tâches TypeScript écrivent leurs exécutions dans JobRun ; les
// trois tâches de sauvegarde sont des scripts shell, supervisés par
// OnFailure=tempo-alert@ et par le test de restauration, sans suivi en base.

import { addDays, isoWeekday, todayISO } from '@/lib/dates';
import { resolveCivilTime } from '@/lib/shift-time';

/** Fuseau explicite des minuteurs quotidiens, mensuels et annuels. */
export const JOB_TIME_ZONE = 'Europe/Paris';

export interface JobSchedule {
  /** Unité systemd, sans suffixe (.service / .timer). */
  unit: string;
  /** Nom affiché aux administrateurs de la plateforme. */
  label: string;
  /** Copie exacte de la ligne OnCalendar du minuteur. */
  onCalendar: string;
  /** Script TypeScript lancé par l'unité ; null pour une tâche shell. */
  script: string | null;
  /** Délai après l'heure prévue avant de signaler une exécution manquante. */
  graceMinutes: number;
  /** TimeoutStartSec de l'unité : au-delà, systemd a arrêté le processus. */
  timeoutMinutes: number;
}

// Marges : 30 minutes pour les tâches toutes les cinq minutes (six passages
// manqués, au-delà d'un déploiement ordinaire) ; deux heures pour les autres,
// qui couvrent le délai aléatoire du minuteur, la durée de la tâche et les
// relances automatiques (Restart=on-failure).
export const JOB_SCHEDULES = {
  'shift-swap-expiry': {
    unit: 'tempo-shift-swap-expiry', label: 'Expiration des échanges de planning',
    onCalendar: '*:0/5', script: 'scripts/run-shift-swap-expiry.ts', graceMinutes: 30, timeoutMinutes: 4,
  },
  'dependency-audit': {
    unit: 'tempo-dependency-audit', label: 'Audit des dépendances',
    onCalendar: 'Mon *-*-* 07:15:00 Europe/Paris', script: null, graceMinutes: 120, timeoutMinutes: 10,
  },
  logrotate: {
    unit: 'tempo-logrotate', label: 'Rotation des journaux',
    onCalendar: '*:0/15', script: null, graceMinutes: 30, timeoutMinutes: 2,
  },
  accrual: {
    unit: 'tempo-accrual', label: 'Acquisition mensuelle des droits',
    onCalendar: '*-*-01 01:30:00 Europe/Paris', script: 'scripts/run-accrual.ts', graceMinutes: 120, timeoutMinutes: 30,
  },
  'attendance-reminders': {
    unit: 'tempo-attendance-reminders', label: 'Rappels de pointage',
    onCalendar: '*:0/5', script: 'scripts/run-attendance-reminders.ts', graceMinutes: 30, timeoutMinutes: 4,
  },
  backup: {
    unit: 'tempo-backup', label: 'Sauvegarde des bases toutes les six heures',
    onCalendar: '*-*-* 00,06,12,18:30:00 Europe/Paris', script: null, graceMinutes: 120, timeoutMinutes: 60,
  },
  'backup-offsite': {
    unit: 'tempo-backup-offsite', label: 'Copie hors site des sauvegardes',
    onCalendar: '*-*-* 05:30:00 Europe/Paris', script: null, graceMinutes: 120, timeoutMinutes: 60,
  },
  closeout: {
    unit: 'tempo-closeout', label: 'Clôture annuelle des soldes',
    onCalendar: '*-*-* 04:05:00 Europe/Paris', script: 'scripts/close-year.ts', graceMinutes: 120, timeoutMinutes: 30,
  },
  'email-outbox': {
    unit: 'tempo-email-outbox', label: 'Envoi des courriels en attente',
    onCalendar: '*:0/5', script: 'scripts/run-email-outbox.ts', graceMinutes: 30, timeoutMinutes: 25,
  },
  'offboarding-sweep': {
    unit: 'tempo-offboarding-sweep', label: 'Balayage des départs',
    onCalendar: '*-*-* 03:45:00 Europe/Paris', script: 'scripts/run-offboarding-sweep.ts', graceMinutes: 120, timeoutMinutes: 30,
  },
  projection: {
    unit: 'tempo-projection', label: 'Projection mensuelle des soldes',
    onCalendar: '*-*-01 02:10:00 Europe/Paris', script: 'scripts/run-projection-alerts.ts', graceMinutes: 120, timeoutMinutes: 30,
  },
  recharge: {
    unit: 'tempo-recharge', label: 'Exécutions des programmes de recharge',
    onCalendar: '*-*-* 01:45:00 Europe/Paris', script: 'scripts/run-recharge-programs.ts', graceMinutes: 120, timeoutMinutes: 30,
  },
  reminders: {
    unit: 'tempo-reminders', label: 'Rappels quotidiens',
    onCalendar: '*-*-* 08:00:00 Europe/Paris', script: 'scripts/run-reminders.ts', graceMinutes: 120, timeoutMinutes: 30,
  },
  'restore-test': {
    unit: 'tempo-restore-test', label: 'Test hebdomadaire de restauration',
    onCalendar: 'Sun *-*-* 04:30:00 Europe/Paris', script: null, graceMinutes: 120, timeoutMinutes: 30,
  },
  retention: {
    unit: 'tempo-retention', label: 'Purge de rétention',
    onCalendar: '*-*-* 04:30:00 Europe/Paris', script: 'scripts/run-retention.ts', graceMinutes: 120, timeoutMinutes: 30,
  },
} as const satisfies Record<string, JobSchedule>;

export type JobName = keyof typeof JOB_SCHEDULES;

/** Tâches qui écrivent leurs exécutions dans JobRun (scripts TypeScript). */
export const TRACKED_JOBS = [
  'accrual', 'attendance-reminders', 'closeout', 'email-outbox',
  'offboarding-sweep', 'projection', 'recharge', 'reminders', 'retention', 'shift-swap-expiry',
] as const satisfies readonly JobName[];

/**
 * Tâches suivies mais volontairement désactivées à l'installation : leur
 * minuteur est copié sans être activé, et l'absence de JobRun ne doit pas
 * produire d'alerte avant que l'exploitant ne l'allume explicitement.
 */
export const DEFAULT_OFF_JOBS = ['recharge'] as const satisfies readonly TrackedJobName[];

export type TrackedJobName = (typeof TRACKED_JOBS)[number];

export function isTrackedJob(value: string): value is TrackedJobName {
  return (TRACKED_JOBS as readonly string[]).includes(value);
}

export type JobCadence =
  | { kind: 'every'; minutes: number }
  | { kind: 'calendar'; month: number | null; day: number | null; isoWeekday: number | null; minute: number; additionalMinutes?: number[] };

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

/**
 * Lit le sous-ensemble d'OnCalendar employé par le dépôt :
 * « *:0/N » (toutes les N minutes) et « [Jour] *-MM-JJ HH:MM:SS Europe/Paris »,
 * où mois et jour valent « * » ou une valeur fixe. Toute autre forme est
 * refusée : une cadence mal comprise donnerait de fausses alertes.
 */
export function parseOnCalendar(expression: string): JobCadence {
  const every = /^\*:0\/(\d{1,2})$/.exec(expression);
  if (every) {
    const minutes = Number(every[1]);
    if (minutes < 1 || 60 % minutes !== 0) throw new Error(`Cadence non prise en charge : ${expression}`);
    return { kind: 'every', minutes };
  }
  const calendar = /^(?:(Mon|Tue|Wed|Thu|Fri|Sat|Sun) )?\*-(\*|\d{2})-(\*|\d{2}) (\d{2}(?:,\d{2})*):(\d{2}):00 Europe\/Paris$/.exec(expression);
  if (!calendar) throw new Error(`Cadence non prise en charge : ${expression}`);
  const [, weekday, month, day, hour, minute] = calendar;
  const hours = [...new Set(hour.split(',').map(Number))].sort((a, b) => a - b);
  const parsed = {
    kind: 'calendar' as const,
    month: month === '*' ? null : Number(month),
    day: day === '*' ? null : Number(day),
    isoWeekday: weekday ? WEEKDAYS[weekday] : null,
    minute: hours[0] * 60 + Number(minute),
    ...(hours.length > 1 ? { additionalMinutes: hours.slice(1).map((h) => h * 60 + Number(minute)) } : {}),
  };
  if ((parsed.month !== null && (parsed.month < 1 || parsed.month > 12))
    || (parsed.day !== null && (parsed.day < 1 || parsed.day > 28))
    || hours.some((h) => h > 23) || Number(minute) > 59) {
    throw new Error(`Cadence non prise en charge : ${expression}`);
  }
  return parsed;
}

/**
 * Dernier instant prévu par la cadence, au plus tard à `at`. Les horaires
 * civils sont lus dans le fuseau de Paris ; une heure sautée au passage à
 * l'heure d'été est ignorée comme par systemd, une heure
 * doublée prend sa première occurrence.
 */
export function previousOccurrence(cadence: JobCadence, at: Date): Date {
  if (cadence.kind === 'every') {
    // Les décalages de Paris sont des heures entières : un multiple de N
    // minutes en UTC est aussi un multiple de N minutes en heure locale.
    const step = cadence.minutes * 60_000;
    return new Date(Math.floor(at.getTime() / step) * step);
  }
  const today = todayISO(JOB_TIME_ZONE, at);
  for (let back = 0; back <= 400; back += 1) {
    const date = addDays(today, -back);
    if (cadence.month !== null && Number(date.slice(5, 7)) !== cadence.month) continue;
    if (cadence.day !== null && Number(date.slice(8, 10)) !== cadence.day) continue;
    if (cadence.isoWeekday !== null && isoWeekday(date) !== cadence.isoWeekday) continue;
    const minutes = [cadence.minute, ...(cadence.additionalMinutes ?? [])].sort((a, b) => b - a);
    for (const minute of minutes) {
      const { instant, adjustment } = resolveCivilTime(date, minute, JOB_TIME_ZONE);
      if (adjustment === 'after_gap') continue;
      if (instant.getTime() <= at.getTime()) return instant;
    }
  }
  throw new Error('Aucune occurrence dans les 400 derniers jours.');
}
