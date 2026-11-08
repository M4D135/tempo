import { describe, expect, it } from 'vitest';
import { calculateExpectedAttendance, type ExpectedRequestSource } from '@/server/services/attendance-expected';

const date = '2020-01-07';
const window = { id: 'window', version: 2, startDate: date, endDate: date, configVersion: 1, settingsSnapshot: { revisions: [] }, publishedAt: new Date('2020-01-06T09:00:00Z') };
const shift = { id: 'shift', version: 1, draft: window, date, slotCode: 'DAY', positionCode: 'TEST', startMinute: 480, endMinute: 960, endDayOffset: 0, breakMinutes: 30, timeZone: 'UTC', startsAt: new Date(`${date}T08:00:00Z`), endsAt: new Date(`${date}T16:00:00Z`), requiredSkillIds: [] };
const request: ExpectedRequestSource = { id: 'leave', version: 3, status: 'CANCELLATION_PENDING', startDate: date, endDate: date, startPart: 'MORNING', endPart: 'MORNING' };
const input = () => ({ organizationId: 'org', teamId: 'team', userId: 'user', workDate: date, window, shifts: [shift], requests: [request] });

describe('prévu partagé : compatibilité des sources historiques', () => {
  it('conserve exactement l’empreinte produite avant extraction et la pause proportionnelle', () => {
    // Empreintes rejouées depuis canonicalPlanningSource du commit 082f5d9.
    const result = calculateExpectedAttendance(input());
    expect(result).toMatchObject({ expectedMinutes: 225, sourceFingerprint: 'ced40b8457a41b37d5b8c2d61af10b449cc60dd07725e6bbe41a9c868bfa1051' });
    expect(calculateExpectedAttendance({ ...input(), window: null, shifts: [], requests: [] })).toEqual({ expectedMinutes: null, source: 'none', sourceFingerprint: '167d7bf134d34a8e165b7736c3b704973d68707613265b6f6e8113bbdcb80439' });
  });
  it('ignore les métadonnées des lectures en lots et garde une projection publique minimale', () => {
    const batch = { ...input(), shifts: [{ ...shift, userId: 'user', unrelated: 'PRIVATE_EXTRA' }], requests: [{ ...request, privateReason: 'PRIVATE_EXTRA', userId: 'user' }] };
    expect(calculateExpectedAttendance(batch)).toEqual(calculateExpectedAttendance(input()));
    expect(JSON.stringify(calculateExpectedAttendance(batch))).not.toContain('PRIVATE_EXTRA');
  });
  it('départage les ordres de lecture et détecte la modification d’une source à durée identique', () => {
    const other = { ...request, id: 'second' };
    const before = calculateExpectedAttendance({ ...input(), requests: [request, other] });
    expect(calculateExpectedAttendance({ ...input(), requests: [other, request] })).toEqual(before);
    const after = calculateExpectedAttendance({ ...input(), requests: [{ ...request, version: 4 }, other] });
    expect(after.expectedMinutes).toBe(before.expectedMinutes);
    expect(after.sourceFingerprint).not.toBe(before.sourceFingerprint);
  });
});
