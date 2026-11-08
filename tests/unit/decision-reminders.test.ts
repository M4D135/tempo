import { describe, expect, it } from 'vitest';
import { decisionWaitingSince, decisionReminderType, parseDecisionReminder, REMINDER_STATUSES } from '@/server/domain/decision-reminders';

const date = (day: number) => new Date(`2030-01-${String(day).padStart(2, '0')}T08:00:00Z`);
const base = { submittedAt: date(1), sequence: 3, approvedSteps: [{ sequence: 1, actedAt: date(2) }, { sequence: 2, actedAt: date(3) }] };
describe('attente de la décision courante', () => {
  it('démarre l’étape suivante à la décision précédente', () => {
    expect(decisionWaitingSince({ ...base, status: 'PENDING', events: [] })).toEqual(date(3));
  });
  it.each([
    ['CANCELLATION_PENDING', 'cancellation_requested'], ['SHORTEN_PENDING', 'shorten_requested'],
  ])('repart à la nouvelle demande %s, même après une longue absence', (status, type) => {
    expect(decisionWaitingSince({ ...base, status, events: [{ type, createdAt: date(4) }, { type, createdAt: date(8) }] })).toEqual(date(8));
    expect(decisionWaitingSince({ ...base, status, events: [] })).toBeNull();
  });
  it('refuse un état terminé ou une date invalide', () => {
    expect(decisionWaitingSince({ ...base, status: 'APPROVED', events: [] })).toBeNull();
    expect(decisionWaitingSince({ ...base, status: 'PENDING', submittedAt: new Date(NaN), events: [] })).toBeNull();
  });
  it.each(REMINDER_STATUSES)('identifie les seuls rappels reconnus de %s', (status) => {
    for (const level of ['J2', 'J5'] as const) expect(parseDecisionReminder(decisionReminderType(status, level))).toEqual({ status, escalation: false });
    expect(parseDecisionReminder(decisionReminderType(status, 'J5', true))).toEqual({ status, escalation: true });
    expect(parseDecisionReminder('reminder_unrecognized')).toBeNull();
  });
});
