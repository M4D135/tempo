import { describe, expect, it } from 'vitest';
import { approvalReminderLevel, emailRetryDelayMs, emailPreference } from '@/server/domain/email-outbox';

describe('politique de rappels et reprises email', () => {
  it.each([[0, null], [1, null], [2, 'J2'], [3, 'J2'], [4, 'J2'], [5, 'J5'], [6, 'J5'], [35, 'J5']] as const)(
    'rattrape le palier utile à J%s sans rejouer les paliers antérieurs', (age, expected) => {
      expect(approvalReminderLevel(age)).toBe(expected);
    },
  );
  it('borne et espace les reprises', () => {
    expect([1, 2, 3, 4, 5, 6, 20].map(emailRetryDelayMs)).toEqual([
      60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000,
    ]);
  });
  it('classe aussi J1 dans les préférences de rappels', () => {
    expect(emailPreference('reminder_leave_j1')).toBe('notifyReminders');
    expect(emailPreference('approval_requested')).toBe('notifyApprovals');
    expect(emailPreference('request_rejected')).toBe('notifyDecisions');
  });
});
