// Constat P4 : un formateur Intl par fuseau, réutilisé ; mêmes résultats.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { todayISO } from '@/lib/dates';
import { attendanceWorkDate, isAttendanceTimeZone } from '@/server/domain/attendance';

describe('formateurs de fuseau réutilisés', () => {
  afterEach(() => vi.restoreAllMocks());

  it('ne recrée aucun formateur pour un fuseau déjà vu', () => {
    const at = Date.parse('2026-03-29T00:30:00Z');
    expect(attendanceWorkDate(at, 'Europe/Paris', 120)).toBe('2026-03-28');
    expect(todayISO('Pacific/Kiritimati', new Date(at))).toBe('2026-03-29');
    const spy = vi.spyOn(Intl, 'DateTimeFormat');
    for (let index = 0; index < 1000; index++) {
      attendanceWorkDate(at + index * 60_000, 'Europe/Paris', 120);
      todayISO('Pacific/Kiritimati', new Date(at));
      isAttendanceTimeZone('Europe/Paris');
    }
    expect(spy).not.toHaveBeenCalled();
    expect(attendanceWorkDate(Date.parse('2026-03-29T01:30:00Z'), 'Europe/Paris', 120)).toBe('2026-03-29');
  });

  it('refuse toujours un fuseau invalide, sans le mettre en cache', () => {
    expect(isAttendanceTimeZone('Mars/Olympus')).toBe(false);
    expect(isAttendanceTimeZone('Mars/Olympus')).toBe(false);
    expect(() => attendanceWorkDate(0, 'Mars/Olympus')).toThrow('fuseau');
  });
});
