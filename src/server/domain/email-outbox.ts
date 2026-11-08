/** Politique de livraison pure ; aucune donnée privée dans la file. */
export const EMAIL_TTL_MS = 24 * 60 * 60 * 1000;
export const EMAIL_LEASE_MS = 5 * 60 * 1000;
export const EMAIL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const EMAIL_MAX_ATTEMPTS = 6;
export const EMAIL_BATCH_SIZE = 25;

export function emailRetryDelayMs(attempts: number): number {
  return Math.min(60 * 60 * 1000, 60 * 1000 * 2 ** Math.max(0, attempts - 1));
}

export function approvalReminderLevel(ageInCivilDays: number): 'J2' | 'J5' | null {
  // En rattrapage, seul le palier le plus récent est utile : pas de rafale J2+J5.
  return ageInCivilDays >= 5 ? 'J5' : ageInCivilDays >= 2 ? 'J2' : null;
}

export function emailPreference(eventType: string): 'notifyApprovals' | 'notifyDecisions' | 'notifyReminders' {
  if (eventType === 'approval_requested') return 'notifyApprovals';
  if (eventType.startsWith('reminder_')) return 'notifyReminders';
  return 'notifyDecisions';
}
