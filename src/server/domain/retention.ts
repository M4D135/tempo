/**
 * Moteur pur de rétention RGPD — aucune I/O.
 * Calcule les cutoffs et classe les objets éligibles à la purge.
 */

export interface RetentionConfig {
  notificationsDays: number;
  auditDays: number;
  archivedRequestsDays: number;
  messagesDays: number;
  /** Demandes de compte déjà acceptées ou refusées. */
  accountRequestsDays: number;
  /** Pointages, corrections, planning publié, échanges et relèves (constat R4). */
  operationsDays: number;
}

export interface RetentionCutoffs {
  notificationsBefore: Date;
  auditBefore: Date;
  archivedRequestsBefore: Date;
  messagesBefore: Date;
  accountRequestsBefore: Date;
  operationsBefore: Date;
}

export const DEFAULT_RETENTION: RetentionConfig = {
  notificationsDays: 365,
  auditDays: 1825,
  archivedRequestsDays: 730,
  messagesDays: 365,
  accountRequestsDays: 365,
  operationsDays: 1825,
};

/** Article D3171-16 du Code du travail : les décomptes de durée du travail se gardent un an. */
export const OPERATIONS_MINIMUM_DAYS = 365;

/**
 * Constat T5 : les événements d'audit sans organisation sont des échecs de
 * connexion avec adresse IP ; la CNIL recommande de conserver ces journaux
 * de six mois à un an.
 */
export const GLOBAL_AUDIT_DAYS = 365;

/** Libellés des catégories purgées, dans l'ordre d'affichage. */
export const RETENTION_CATEGORY_LABELS = {
  notifications: 'Notifications',
  auditEvents: 'Événements d’audit',
  requests: 'Demandes archivées',
  messages: 'Messages',
  sessions: 'Sessions expirées',
  accountRequests: 'Demandes de compte',
  attendancePunches: 'Pointages',
  attendanceApprovals: 'Journées de pointage validées',
  attendanceCorrections: 'Corrections de pointage',
  shiftSwaps: 'Échanges de service',
  teamShifts: 'Services planifiés',
  planningDrafts: 'Plannings',
  shiftHandovers: 'Relèves',
} as const;

export type RetentionCategory = keyof typeof RETENTION_CATEGORY_LABELS;

/** Calcule les dates de cutoff à partir de la config et d'une date de référence. */
export function computeCutoffs(config: RetentionConfig, now: Date): RetentionCutoffs {
  const daysToMs = (d: number) => d * 24 * 60 * 60 * 1000;
  return {
    notificationsBefore: new Date(now.getTime() - daysToMs(config.notificationsDays)),
    auditBefore: new Date(now.getTime() - daysToMs(config.auditDays)),
    archivedRequestsBefore: new Date(now.getTime() - daysToMs(config.archivedRequestsDays)),
    messagesBefore: new Date(now.getTime() - daysToMs(config.messagesDays)),
    accountRequestsBefore: new Date(now.getTime() - daysToMs(config.accountRequestsDays)),
    operationsBefore: new Date(now.getTime() - daysToMs(config.operationsDays)),
  };
}

/**
 * Statuts d'une demande éligible à la purge : brouillon, retirée ou annulée,
 * refusée. Une demande approuvée n'est jamais purgée par la rétention.
 */
export const PURGEABLE_REQUEST_STATUSES = ['DRAFT', 'CANCELLED', 'REJECTED'] as const;

export interface RequestPurgeCandidate {
  status: string;
  updatedAt: Date;
}

/**
 * Constat R4 : l'échéance court depuis la dernière modification de la demande,
 * c'est-à-dire le jour du retrait ou de l'annulation, pas celui de
 * l'approbation ; un brouillon part sur sa dernière modification.
 */
export function isRequestPurgeable(request: RequestPurgeCandidate, cutoff: Date): boolean {
  if (!(PURGEABLE_REQUEST_STATUSES as readonly string[]).includes(request.status)) return false;
  return request.updatedAt < cutoff;
}

const DURATION_LABELS: Record<keyof RetentionConfig, string> = {
  notificationsDays: 'Notifications',
  auditDays: 'Journal d’audit',
  archivedRequestsDays: 'Demandes archivées',
  messagesDays: 'Messages internes',
  accountRequestsDays: 'Demandes de compte décidées',
  operationsDays: 'Pointages, planning, échanges et relèves',
};

/** Valide que la config est raisonnable (pas de valeur négative ou absurde). */
export function validateRetentionConfig(config: RetentionConfig): string[] {
  const errors: string[] = [];
  const checks: [keyof RetentionConfig, number, number][] = [
    ['notificationsDays', 1, 3650],
    ['auditDays', 30, 36500],
    ['archivedRequestsDays', 30, 36500],
    ['messagesDays', 1, 3650],
    ['accountRequestsDays', 30, 3650],
    ['operationsDays', OPERATIONS_MINIMUM_DAYS, 36500],
  ];
  for (const [key, min, max] of checks) {
    const v = config[key];
    if (!Number.isInteger(v) || v < min || v > max) {
      const reason = key === 'operationsDays' && Number.isInteger(v) && v < min
        ? ' : l’article D3171-16 du Code du travail impose de garder un an les décomptes de durée du travail'
        : '';
      errors.push(`${DURATION_LABELS[key]} : saisissez un nombre entier de jours entre ${min.toLocaleString('fr-FR')} et ${max.toLocaleString('fr-FR')} (saisi : ${v})${reason}.`);
    }
  }
  return errors;
}
