/** Rappels des trois décisions : le délai repart à chaque nouvelle demande. */
export const REMINDER_STATUSES = ['PENDING', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] as const;
export type ReminderStatus = typeof REMINDER_STATUSES[number];
export const DECISION_REMINDERS = {
  PENDING: { key: 'approval', label: 'Pré-validation', event: 'submitted' },
  CANCELLATION_PENDING: { key: 'cancellation', label: 'Annulation', event: 'cancellation_requested' },
  SHORTEN_PENDING: { key: 'shortening', label: 'Raccourcissement', event: 'shorten_requested' },
} as const;

export function reminderPolicy(status: string) {
  return REMINDER_STATUSES.includes(status as ReminderStatus) ? DECISION_REMINDERS[status as ReminderStatus] : null;
}

export function decisionWaitingSince(input: {
  status: string;
  submittedAt: Date | null;
  sequence: number;
  events: readonly { type: string; createdAt: Date }[];
  approvedSteps: readonly { sequence: number; actedAt: Date | null }[];
}): Date | null {
  const policy = reminderPolicy(input.status);
  if (!policy) return null;
  const requestedAt = input.status === 'PENDING' ? input.submittedAt : input.events
    .filter((event) => event.type === policy.event)
    .reduce<Date | null>((latest, event) => !latest || event.createdAt > latest ? event.createdAt : latest, null);
  if (!requestedAt || !Number.isFinite(requestedAt.getTime())) return null;
  return input.approvedSteps
    .filter((step) => step.sequence < input.sequence && step.actedAt && Number.isFinite(step.actedAt.getTime()))
    .reduce((latest, step) => step.actedAt! > latest ? step.actedAt! : latest, requestedAt);
}

export function decisionReminderType(status: ReminderStatus, level: 'J2' | 'J5', escalation = false): string {
  // Compatibilité des clés et types déjà enregistrés pour les pré-validations.
  if (escalation && status === 'PENDING') return 'reminder_escalation_j5';
  return `reminder_${DECISION_REMINDERS[status].key}_${escalation ? 'escalation_' : ''}${level.toLowerCase()}`;
}

export function parseDecisionReminder(type: string): { status: ReminderStatus; escalation: boolean } | null {
  for (const status of REMINDER_STATUSES) {
    if (type === decisionReminderType(status, 'J5', true)) return { status, escalation: true };
    if (type === decisionReminderType(status, 'J2') || type === decisionReminderType(status, 'J5')) return { status, escalation: false };
  }
  return null;
}
