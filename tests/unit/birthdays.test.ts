import { describe, expect, it } from 'vitest';
import {
  birthdayDateForMonth,
  birthdayDateForYear,
  birthDateValidationError,
} from '@/server/domain/birthdays';

describe('anniversaires', () => {
  it('valide une date civile passée et accepte son effacement', () => {
    expect(birthDateValidationError('1992-07-14', '2026-07-28')).toBeNull();
    expect(birthDateValidationError('', '2026-07-28')).toBeNull();
    expect(birthDateValidationError('2026-02-30', '2026-07-28')).toMatch(/valide/);
    expect(birthDateValidationError('2026-08-01', '2026-07-28')).toMatch(/futur/);
  });

  it('projette sans conserver l’année de naissance', () => {
    expect(birthdayDateForYear('1989-07-14', 2026)).toBe('2026-07-14');
    expect(birthdayDateForMonth('1989-07-14', '2026-07')).toBe('2026-07-14');
    expect(birthdayDateForMonth('1989-07-14', '2026-08')).toBeNull();
  });

  it('célèbre un 29 février le 28 lors des années non bissextiles', () => {
    expect(birthdayDateForYear('1992-02-29', 2028)).toBe('2028-02-29');
    expect(birthdayDateForYear('1992-02-29', 2027)).toBe('2027-02-28');
  });
});
