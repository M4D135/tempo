import { describe, expect, it } from 'vitest';
import { formatTimeOfDay, parseTimeOfDay } from '@/lib/time-of-day';

describe('heure de changement de journée', () => {
  it('convertit minuit, une limite de nuit et la dernière minute sans arrondi', () => {
    for (const [time, minutes] of [['00:00', 0], ['04:00', 240], ['23:59', 1439]] as const) {
      expect(parseTimeOfDay(time)).toBe(minutes);
      expect(formatTimeOfDay(minutes)).toBe(time);
    }
  });
  it.each(['', '24:00', '23:60', '4:00', '-1:00', '04:00Z', ' 04:00', '04:00:30'])('refuse une heure qui modifierait implicitement le réglage : %s', (value) => {
    expect(parseTimeOfDay(value)).toBeNull();
  });
  it.each([-1, 1440, 0.5, NaN])('refuse une valeur stockée hors du jour : %s', (value) => {
    expect(() => formatTimeOfDay(value)).toThrow(RangeError);
  });
});
