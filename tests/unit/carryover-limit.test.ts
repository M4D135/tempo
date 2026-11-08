import { describe, expect, it } from 'vitest';
import { carryoverLimitError } from '@/server/domain/carryover-limit';

describe('plafond de report à la clôture', () => {
  it.each([null, 0, 2.5, 5, 365])('accepte %s', (value) => expect(carryoverLimitError(value)).toBeNull());
  it.each([2.3, -1, 365.5, Number.NaN])('refuse %s', (value) => expect(carryoverLimitError(value)).toMatch(/report illimité/));
});
