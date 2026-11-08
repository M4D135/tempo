import { describe, expect, it } from 'vitest';
import { planSettlement } from '@/server/domain/closeout';

describe('planSettlement', () => {
  it('annexe 3b : plafond atteint, le reliquat expire', () => {
    expect(planSettlement({ v: 3, remainingDebt: 0, cap: 5, alreadyCarried: 5 })).toEqual({ repay: 0, carry: 0, expire: 3 });
  });

  it('annexe 4 : sans plafond, tout est reporté', () => {
    expect(planSettlement({ v: 3, remainingDebt: 0, cap: null, alreadyCarried: 0 })).toEqual({ repay: 0, carry: 3, expire: 0 });
  });

  it('annexe 6b : dette restante remboursée en priorité', () => {
    expect(planSettlement({ v: 1, remainingDebt: 1, cap: 0, alreadyCarried: 0 })).toEqual({ repay: 1, carry: 0, expire: 0 });
  });

  it('annexe 3c : demi-journée expirée', () => {
    expect(planSettlement({ v: 0.5, remainingDebt: 0, cap: 5, alreadyCarried: 5 })).toEqual({ repay: 0, carry: 0, expire: 0.5 });
  });

  it('plafond abaissé sous déjà reporté : jamais de report négatif', () => {
    expect(planSettlement({ v: 2, remainingDebt: 0, cap: 1, alreadyCarried: 5 })).toEqual({ repay: 0, carry: 0, expire: 2 });
  });
});
