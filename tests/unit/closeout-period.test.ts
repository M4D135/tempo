import { describe, expect, it } from 'vitest';
import { periodBoundsForDate } from '@/server/services/closeout';

describe('periodBoundsForDate (période CP configurable, spec 01)', () => {
  it('période calendaire par défaut (01/01 → 31/12)', () => {
    expect(periodBoundsForDate('2026-03-15')).toEqual({
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      label: 2026,
    });
    expect(periodBoundsForDate('2026-12-31')).toEqual({
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      label: 2026,
    });
  });

  it('période CP française 01/06 → 31/05 (chevauchement d’année)', () => {
    const june = { startMonth: 6, startDay: 1 };
    // Date en novembre → période 01/06/2026..31/05/2027
    expect(periodBoundsForDate('2026-11-15', june)).toEqual({
      periodStart: '2026-06-01',
      periodEnd: '2027-05-31',
      label: 2026,
    });
    // Date en mars (avant le 01/06) → période précédente 01/06/2025..31/05/2026
    expect(periodBoundsForDate('2026-03-15', june)).toEqual({
      periodStart: '2025-06-01',
      periodEnd: '2026-05-31',
      label: 2025,
    });
    // Exactement le 01/06 → début de nouvelle période
    expect(periodBoundsForDate('2026-06-01', june)).toEqual({
      periodStart: '2026-06-01',
      periodEnd: '2027-05-31',
      label: 2026,
    });
  });

  it(' borne de fin = veille du début suivant (gestion fin d’année)', () => {
    const sept = { startMonth: 9, startDay: 1 };
    expect(periodBoundsForDate('2026-10-01', sept).periodEnd).toBe('2027-08-31');
  });

  it('début en milieu de mois (ex. 15/03)', () => {
    const mid = { startMonth: 3, startDay: 15 };
    expect(periodBoundsForDate('2026-05-01', mid)).toEqual({
      periodStart: '2026-03-15',
      periodEnd: '2027-03-14',
      label: 2026,
    });
  });
});
