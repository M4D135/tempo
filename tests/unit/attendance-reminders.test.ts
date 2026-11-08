import { describe, expect, it } from 'vitest';
import { attendanceReminderEligibility, type AttendanceReminderRule } from '@/server/domain/attendance-reminders';

const ms = (value: string) => new Date(value).getTime();
const points = [{ kind: 'IN' as const, at: ms('2026-10-25T01:00:00Z') }];
const rule: AttendanceReminderRule = { effectiveFrom: '2026-10-25', createdAt: new Date('2026-01-01T00:00:00Z'), workDayStartMinutes: 150, timeZone: 'Europe/Paris', reminderEnabled: true, reminderDelayMinutes: 30, reminderQuietStartMinutes: null, reminderQuietEndMinutes: null, reminderManagerEscalationMinutes: null };

describe('rappels de pointage et changement d’heure', () => {
  it('ne casse plus une règle dont la frontière tombe dans une heure doublée', () => {
    const eligibility = attendanceReminderEligibility({ points, rule, now: ms('2026-10-25T04:30:00Z'), plannedEndAt: ms('2026-10-25T04:00:00Z'), pendingCorrection: false });
    expect(eligibility).toMatchObject({ personal: true, manager: false });
  });
});
