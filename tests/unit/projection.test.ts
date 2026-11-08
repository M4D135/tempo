import { describe, expect, it } from 'vitest';
import { calculateProjection } from '@/server/domain/projection';

describe('projection des jours perdus', () => {
  it('projette le solde avec acquisition et scénario', () => {
    expect(calculateProjection({
      available: 10,
      futureAccrual: 5,
      scenarioDays: 3,
      carryoverLimit: 8,
    })).toEqual({ projectedBalance: 12, lostDays: 4 });
  });

  it('une limite nulle signifie report illimité', () => {
    expect(calculateProjection({
      available: 20,
      futureAccrual: 0,
      carryoverLimit: null,
    }).lostDays).toBe(0);
  });

  it('ne produit jamais de jours perdus négatifs', () => {
    expect(calculateProjection({
      available: 2,
      futureAccrual: 0,
      carryoverLimit: 5,
    }).lostDays).toBe(0);
  });
});
