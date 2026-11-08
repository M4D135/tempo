import { describe, expect, it } from 'vitest';
import { validateAttendancePolicy } from '@/server/domain/attendance-policy';

const policy = {
  effectiveFrom: '2030-01-07', timeZone: 'Europe/Paris', attendanceEnabled: false,
  webClockEnabled: false, workDayStartMinutes: 0, attendanceToleranceMinutes: 0, reminderEnabled: false, reminderDelayMinutes: 30, reminderQuietStartMinutes: null, reminderQuietEndMinutes: null, reminderManagerEscalationMinutes: null,
};

describe('paramètres du pointage web', () => {
  it('conserve une activation explicite, les limites et le fuseau de l’équipe', () => {
    expect(validateAttendancePolicy(policy)).toEqual(policy);
    const enabled = { ...policy, attendanceEnabled: true, webClockEnabled: true, workDayStartMinutes: 1439, attendanceToleranceMinutes: 1440 };
    expect(validateAttendancePolicy(enabled)).toEqual(enabled);
    expect(validateAttendancePolicy({ ...policy, webClockEnabled: true }).attendanceEnabled).toBe(false);
  });

  it.each([
    { effectiveFrom: '2030-02-30' }, { timeZone: 'France' },
    { workDayStartMinutes: -1 }, { workDayStartMinutes: 1440 }, { workDayStartMinutes: 1.5 },
    { attendanceToleranceMinutes: -1 }, { attendanceToleranceMinutes: 1441 }, { attendanceToleranceMinutes: 0.5 },
  ])('refuse les paramètres invalides : %j', (invalid) => {
    expect(() => validateAttendancePolicy({ ...policy, ...invalid })).toThrow('Vérifiez');
  });

  it('refuse les activations non booléennes sans conversion implicite', () => {
    expect(() => validateAttendancePolicy({ ...policy, attendanceEnabled: 'false' } as unknown as typeof policy)).toThrow('Vérifiez');
    expect(() => validateAttendancePolicy({ ...policy, webClockEnabled: 1 } as unknown as typeof policy)).toThrow('Vérifiez');
  });

  it('ne transmet aucune option d’appareil ni champ inconnu vers la persistance', () => {
    const legacyInput = { ...policy, deviceClockEnabled: true, tokenHash: 'ignored' };
    expect(validateAttendancePolicy(legacyInput)).toEqual(policy);
  });
  it('refuse un début de journée dans une heure de changement d’heure', () => {
    const base = { ...policy, effectiveFrom: '2026-10-01', timeZone: 'Europe/Paris' };
    for (const workDayStartMinutes of [150, 120, 179]) expect(() => validateAttendancePolicy({ ...base, workDayStartMinutes })).toThrow(expect.objectContaining({ code: 'dst_work_day_start' }));
    expect(() => validateAttendancePolicy({ ...base, workDayStartMinutes: 150 })).toThrow('Le début de journée à 02:30 tombe dans l’heure du changement d’heure du 25/10/2026 (de 02:00 à 03:00). Choisissez une heure en dehors de cette plage.');
  });
  it('accepte les heures hors plage et les fuseaux sans changement', () => {
    const base = { ...policy, effectiveFrom: '2026-10-01', timeZone: 'Europe/Paris' };
    expect(validateAttendancePolicy({ ...base, workDayStartMinutes: 180 }).workDayStartMinutes).toBe(180);
    expect(validateAttendancePolicy({ ...base, workDayStartMinutes: 60 }).workDayStartMinutes).toBe(60);
    expect(validateAttendancePolicy({ ...base, timeZone: 'Asia/Tokyo', workDayStartMinutes: 150 }).workDayStartMinutes).toBe(150);
  });
});
