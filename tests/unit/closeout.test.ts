import { describe, expect, it } from 'vitest';
import { computeCloseout } from '@/server/domain/closeout';

describe('computeCloseout', () => {
  it('solde nul ou négatif : rien à faire', () => {
    expect(computeCloseout({ available: 0, carryoverLimit: null })).toEqual({ expired: 0, carryover: 0, debt: 0 });
    expect(computeCloseout({ available: -3, carryoverLimit: 5 })).toEqual({ expired: 0, carryover: 0, debt: 3 });
  });

  it('report illimité (null) : tout est reporté, rien n’expire', () => {
    expect(computeCloseout({ available: 12.5, carryoverLimit: null })).toEqual({ expired: 0, carryover: 12.5, debt: 0 });
  });

  it('plafond de report : l’excédent expire', () => {
    expect(computeCloseout({ available: 12, carryoverLimit: 5 })).toEqual({ expired: 7, carryover: 5, debt: 0 });
  });

  it('reliquat sous le plafond : tout est reporté', () => {
    expect(computeCloseout({ available: 3.5, carryoverLimit: 5 })).toEqual({ expired: 0, carryover: 3.5, debt: 0 });
  });

  it('plafond zéro : tout expire (RTT sans report)', () => {
    expect(computeCloseout({ available: 8, carryoverLimit: 0 })).toEqual({ expired: 8, carryover: 0, debt: 0 });
  });

  it('granularité demi-journée préservée', () => {
    const r = computeCloseout({ available: 6.5, carryoverLimit: 4 });
    expect(r.carryover).toBe(4);
    expect(r.expired).toBe(2.5);
    expect(r.debt).toBe(0);
    expect((r.carryover * 2) % 1).toBe(0);
    expect((r.expired * 2) % 1).toBe(0);
  });

  it('plafond négatif traité comme zéro', () => {
    expect(computeCloseout({ available: 4, carryoverLimit: -1 })).toEqual({ expired: 4, carryover: 0, debt: 0 });
  });
});
