import { describe, expect, it } from 'vitest';
import { monthlyAccrualPeriod } from '@/server/domain/accrual';

describe('mois civil d’acquisition', () => {
  it('regroupe le premier et le dernier jour du mois dans la même acquisition', () => {
    expect(monthlyAccrualPeriod('2026-09-01')).toEqual(monthlyAccrualPeriod('2026-09-30'));
  });

  it('borne février bissextile et le passage décembre/janvier sans fuseau horaire', () => {
    expect(monthlyAccrualPeriod('2028-02-29')).toEqual({ month: '2028-02', start: '2028-02-01', endExclusive: '2028-03-01' });
    expect(monthlyAccrualPeriod('2026-12-31')).toEqual({ month: '2026-12', start: '2026-12-01', endExclusive: '2027-01-01' });
  });

  it('refuse une date invalide avant de construire une clé d’acquisition', () => {
    expect(() => monthlyAccrualPeriod('2026-02-29')).toThrow(/Date civile invalide/);
  });
});
