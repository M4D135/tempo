import { describe, expect, it } from 'vitest';
import {
  calendarChanges,
  dayClampNote,
  isOccurrenceDate,
  isPastOnce,
  isRechargeRunReplayable,
  isRechargeRunTerminal,
  nextOccurrence,
  occurrencesBetween,
  rechargeSourceKey,
  type RechargeSpec,
} from '@/server/domain/recharge-programs';

const spec = (overrides: Partial<RechargeSpec> = {}): RechargeSpec => ({
  cadence: 'MONTHLY',
  firstDate: '2026-01-31',
  ...overrides,
});

describe('récurrences des programmes de recharge', () => {
  it('ramène le 31 au dernier jour existant et documente le clamp', () => {
    expect(nextOccurrence(spec(), '2026-02-01')).toBe('2026-02-28');
    expect(nextOccurrence(spec(), '2028-02-01')).toBe('2028-02-29');
    expect(nextOccurrence(spec(), '2026-04-01')).toBe('2026-04-30');
    expect(dayClampNote(spec(), 2026, 4)).toContain('ramenée au 30');
    expect(dayClampNote(spec(), 2026, 3)).toBeNull();
  });

  it('honore la première date, la fin optionnelle et l’exclusion stricte', () => {
    const bounded = spec({ firstDate: '2026-01-15', endDate: '2026-03-31', dayOfMonth: 15 });
    expect(occurrencesBetween(bounded, '2026-01-01', '2026-12-31')).toEqual([
      '2026-01-15', '2026-02-15', '2026-03-15',
    ]);
    expect(nextOccurrence(bounded, '2026-03-15', '2026-03-15')).toBeNull();
  });

  it('gère une ponctuelle passée et une annuelle', () => {
    expect(nextOccurrence(spec({ cadence: 'ONCE', firstDate: '2026-05-01' }), '2026-04-01')).toBe('2026-05-01');
    expect(nextOccurrence(spec({ cadence: 'ONCE', firstDate: '2026-05-01' }), '2026-05-02')).toBeNull();
    expect(isPastOnce(spec({ cadence: 'ONCE', firstDate: '2026-05-01' }), '2026-05-02')).toBe(true);

    const yearly = spec({ cadence: 'YEARLY', firstDate: '2026-09-30', monthOfYear: 9 });
    expect(nextOccurrence(yearly, '2026-10-01')).toBe('2027-09-30');
    expect(occurrencesBetween(yearly, '2026-01-01', '2028-12-31')).toEqual([
      '2026-09-30', '2027-09-30', '2028-09-30',
    ]);
  });

  it('reconnaît exactement une occurrence et les changements de calendrier', () => {
    const monthly = spec({ firstDate: '2026-01-15', dayOfMonth: 15 });
    expect(isOccurrenceDate(monthly, '2026-02-15')).toBe(true);
    expect(isOccurrenceDate(monthly, '2026-02-16')).toBe(false);
    expect(isOccurrenceDate(monthly, '2025-12-15')).toBe(false);

    expect(calendarChanges(monthly, { ...monthly, dayOfMonth: 16 })).toContain('le jour du mois');
    expect(calendarChanges(monthly, { ...monthly, endDate: '2026-12-31' })).toContain('la date de fin');
    expect(calendarChanges(monthly, { ...monthly })).toEqual([]);
  });

  it('expose des clés d’idempotence stables et des statuts terminaux', () => {
    expect(rechargeSourceKey('p1', '2026-01-15', 'u1')).toBe('recharge:p1:2026-01-15:u1');
    expect(isRechargeRunTerminal('POSTED')).toBe(true);
    expect(isRechargeRunTerminal('COMPLETED')).toBe(true);
    expect(isRechargeRunTerminal('SKIPPED')).toBe(true);
    expect(isRechargeRunTerminal('PARTIAL')).toBe(false);
    expect(isRechargeRunTerminal('FAILED')).toBe(false);
    expect(isRechargeRunTerminal('DEFERRED')).toBe(false);
  });

  it('déclare rejouables exactement les statuts non terminaux (hors RUNNING initial)', () => {
    // Cohérence constante/commentaire : le worker et le rattrapage reprennent
    // PARTIAL/FAILED/DEFERRED/RUNNING ; les terminaux ne sont jamais rejoués.
    for (const status of ['PARTIAL', 'FAILED', 'DEFERRED', 'RUNNING']) {
      expect(isRechargeRunReplayable(status)).toBe(true);
      expect(isRechargeRunTerminal(status)).toBe(false);
    }
    for (const status of ['POSTED', 'COMPLETED', 'SKIPPED']) {
      expect(isRechargeRunReplayable(status)).toBe(false);
      expect(isRechargeRunTerminal(status)).toBe(true);
    }
    expect(isRechargeRunReplayable('INCONNU')).toBe(false);
  });
});
