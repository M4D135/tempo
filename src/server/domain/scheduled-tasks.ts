import { JOB_SCHEDULES, type JobName } from './job-schedule';

export function scheduledJob(value: unknown): JobName {
  if (typeof value !== 'string' || !Object.hasOwn(JOB_SCHEDULES, value)) throw new Error('Tâche planifiée inconnue.');
  return value as JobName;
}

export interface TimerState {
  job: JobName;
  available: boolean;
  enabled: boolean;
  active: boolean;
  state: string;
}

export function parseTimerStates(output: string): TimerState[] {
  const rows = output.trim().split(/\n\s*\n/).map((block) => Object.fromEntries(
    block.split('\n').filter((line) => line.includes('=')).map((line) => {
      const index = line.indexOf('='); return [line.slice(0, index), line.slice(index + 1)];
    }),
  ));
  return (Object.entries(JOB_SCHEDULES) as Array<[JobName, { unit: string }]>).map(([job, { unit }]) => {
    const row = rows.find((row) => row.Id === `${unit}.timer`);
    const enabled = row?.UnitFileState === 'enabled' || row?.UnitFileState === 'enabled-runtime';
    return { job, enabled, active: row?.ActiveState === 'active', state: row?.UnitFileState ?? 'unknown',
      available: row?.LoadState === 'loaded' && ['disabled', 'enabled', 'enabled-runtime'].includes(row.UnitFileState) };
  });
}

export function timerCommand(job: unknown, enabled: boolean): string[] {
  return ['--user', enabled ? 'enable' : 'disable', '--now', `${JOB_SCHEDULES[scheduledJob(job)].unit}.timer`];
}

export const TASK_EFFECTS: Record<JobName, string> = {
  'shift-swap-expiry': 'Ferme les propositions d’échange devenues invalides ou dont le premier service a commencé, sans réaffecter les services.',
  backup: 'Copie les trois bases et les fichiers sur ce VPS. Conservation de 30 jours ; ne protège pas contre la perte du VPS.',
  'restore-test': 'Restaure une sauvegarde dans une base temporaire et vérifie les fichiers, sans remplacer les données servies.',
  'backup-offsite': 'Copie chiffrée vers une destination privée préalablement configurée. Non disponible dans le périmètre VPS seul.',
  'dependency-audit': 'Vérifie les vulnérabilités des dépendances, sans mise à jour automatique.',
  logrotate: 'Compresse et retire les anciens journaux techniques selon leur taille et leur conservation.',
  accrual: 'Crédite les droits mensuels selon les règles configurées.',
  closeout: 'Clôt les exercices et applique les règles de report configurées.',
  'offboarding-sweep': 'Applique les traitements prévus pour les comptes désactivés.',
  projection: 'Calcule les alertes de solde prévisionnel.',
  recharge: 'Exécute les occurrences échues des programmes de recharge actifs, avec rattrapage idempotent et suspension si un droit ou le type de congé a changé.',
  reminders: 'Crée les rappels quotidiens.',
  'attendance-reminders': 'Crée les rappels de pointage.',
  'email-outbox': 'Envoie les courriels en attente si un fournisseur SMTP est configuré.',
  retention: 'Supprime les données au-delà des durées de conservation définies dans l’administration.',
};

export const TASK_CADENCES: Record<JobName, string> = {
  'shift-swap-expiry': 'Toutes les 5 minutes',
  backup: 'Tous les jours à 00h30, 06h30, 12h30 et 18h30',
  'restore-test': 'Dimanche à 04h30', 'backup-offsite': 'Tous les jours à 05h30',
  'dependency-audit': 'Lundi à 07h15', logrotate: 'Toutes les 15 minutes',
  accrual: 'Le 1er du mois à 01h30', closeout: 'Le 1er janvier à 02h00',
  'offboarding-sweep': 'Tous les jours à 03h45', projection: 'Le 1er du mois à 02h10',
  recharge: 'Tous les jours à 01h45',
  reminders: 'Tous les jours à 08h00', 'attendance-reminders': 'Toutes les 5 minutes',
  'email-outbox': 'Toutes les 5 minutes', retention: 'Tous les jours à 04h30',
};
