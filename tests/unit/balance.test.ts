import { describe, expect, it } from 'vitest';
import { checkSufficiency, LedgerError, summarize, validateEntry, type LedgerEntry } from '@/server/domain/balance';

describe('grand livre de soldes', () => {
  it('allocation puis réservation : disponible et réservé corrects (scénario 8)', () => {
    const entries: LedgerEntry[] = [
      { type: 'ALLOCATION', quantity: 25 },
      { type: 'RESERVATION', quantity: -3 },
    ];
    const s = summarize(entries);
    expect(s.available).toBe(22);
    expect(s.reserved).toBe(3);
    expect(s.entitled).toBe(25);
    expect(s.consumed).toBe(0);
  });

  it('approbation : libération + consommation (scénario 10)', () => {
    const s = summarize([
      { type: 'ALLOCATION', quantity: 25 },
      { type: 'RESERVATION', quantity: -3 },
      { type: 'RESERVATION_RELEASE', quantity: 3 },
      { type: 'CONSUMPTION', quantity: -3 },
    ]);
    expect(s.available).toBe(22);
    expect(s.reserved).toBe(0);
    expect(s.consumed).toBe(3);
  });

  it('rejet : la réservation est libérée (scénario 11)', () => {
    const s = summarize([
      { type: 'ALLOCATION', quantity: 25 },
      { type: 'RESERVATION', quantity: -3 },
      { type: 'RESERVATION_RELEASE', quantity: 3 },
    ]);
    expect(s.available).toBe(25);
    expect(s.reserved).toBe(0);
  });

  it('annulation approuvée : restitution', () => {
    const s = summarize([
      { type: 'ALLOCATION', quantity: 25 },
      { type: 'RESERVATION', quantity: -3 },
      { type: 'RESERVATION_RELEASE', quantity: 3 },
      { type: 'CONSUMPTION', quantity: -3 },
      { type: 'RESTITUTION', quantity: 3 },
    ]);
    expect(s.available).toBe(25);
    expect(s.consumed).toBe(0);
  });

  it('ajustements signés et demi-journées', () => {
    const s = summarize([
      { type: 'ALLOCATION', quantity: 20 },
      { type: 'ADJUSTMENT', quantity: 2.5 },
      { type: 'ADJUSTMENT', quantity: -1 },
      { type: 'CONSUMPTION', quantity: -0.5 },
    ]);
    expect(s.available).toBe(21);
    expect(s.adjusted).toBe(1.5);
    expect(s.consumed).toBe(0.5);
  });

  it('suffisance : blocage sans solde (scénario 6)', () => {
    const s = summarize([{ type: 'ALLOCATION', quantity: 2 }]);
    const r = checkSufficiency(s, 3, { balanceRequired: true, allowNegative: false, negativeLimit: 0 });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('insufficient');
    expect(r.projected).toBe(-1);
  });

  it('suffisance : négatif autorisé dans la limite (scénario 7)', () => {
    const s = summarize([{ type: 'ALLOCATION', quantity: 2 }]);
    const okInLimit = checkSufficiency(s, 4, { balanceRequired: true, allowNegative: true, negativeLimit: 2 });
    expect(okInLimit.ok).toBe(true);
    const beyond = checkSufficiency(s, 5, { balanceRequired: true, allowNegative: true, negativeLimit: 2 });
    expect(beyond.ok).toBe(false);
    expect(beyond.code).toBe('negative_limit');
  });

  it('suffisance : type sans solde requis', () => {
    const s = summarize([]);
    const r = checkSufficiency(s, 10, { balanceRequired: false, allowNegative: false, negativeLimit: 0 });
    expect(r.ok).toBe(true);
  });

  it('validation : signes et granularité', () => {
    expect(() => validateEntry({ type: 'RESERVATION', quantity: 3 })).toThrow(LedgerError);
    expect(() => validateEntry({ type: 'ALLOCATION', quantity: -1 })).toThrow(LedgerError);
    expect(() => validateEntry({ type: 'CONSUMPTION', quantity: -0.25 })).toThrow(LedgerError);
    expect(() => validateEntry({ type: 'ADJUSTMENT', quantity: 0 })).toThrow(LedgerError);
    expect(() => validateEntry({ type: 'ADJUSTMENT', quantity: -1.5 })).not.toThrow();
    expect(() => validateEntry({ type: 'RESERVATION', quantity: -2.5 })).not.toThrow();
  });
});
