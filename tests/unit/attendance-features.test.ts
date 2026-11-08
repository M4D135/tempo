import { describe, expect, it } from 'vitest';
import { attendanceKindsForFeatures, canRequestAttendanceCorrectionForFeatures } from '@/server/domain/attendance-features';

describe('désactivation du pointage et poursuite de l’historique', () => {
  it('empêche une entrée et une nouvelle pause, mais permet la sortie et la fin de pause', () => {
    expect(attendanceKindsForFeatures('OUTSIDE', false)).toEqual([]);
    expect(attendanceKindsForFeatures('WORKING', false)).toEqual(['OUT']);
    expect(attendanceKindsForFeatures('BREAK', false)).toEqual(['BREAK_END', 'OUT']);
    expect(attendanceKindsForFeatures('OUTSIDE', true)).toEqual(['IN']);
    expect(attendanceKindsForFeatures('WORKING', true)).toEqual(['BREAK_START', 'OUT']);
  });

  it('ne permet pas de créer une journée inconnue par correction quand le module est arrêté', () => {
    const base = { attendanceEnabled: false, correctionsEnabled: true, rawCount: 0, correctionCount: 0 };
    expect(canRequestAttendanceCorrectionForFeatures(base)).toBe(false);
    expect(canRequestAttendanceCorrectionForFeatures({ ...base, rawCount: 1 })).toBe(true);
    expect(canRequestAttendanceCorrectionForFeatures({ ...base, correctionCount: 1 })).toBe(true);
    expect(canRequestAttendanceCorrectionForFeatures({ ...base, attendanceEnabled: true })).toBe(true);
    expect(canRequestAttendanceCorrectionForFeatures({ ...base, correctionsEnabled: false, rawCount: 2 })).toBe(false);
  });
});
