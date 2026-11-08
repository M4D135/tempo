import { expect, it } from 'vitest';
import { devAllocationYear } from '../../scripts/dev-allocation-options';

it('prend l’année civile du fuseau ou une année explicite', () => {
  const now = new Date('2027-01-01T00:30:00Z');
  expect(devAllocationYear([], 'Europe/Paris', now)).toBe(2027);
  expect(devAllocationYear([], 'America/New_York', now)).toBe(2026);
  expect(devAllocationYear(['--year', '2031'], 'Europe/Paris', now)).toBe(2031);
});

it.each([['--year', '0000'], ['--year', '10000'], ['--year', '2026.0'], ['--year'], ['--yea', '2027'], ['--year', '2027', '--force']])(
  'refuse des options incorrectes : %j', (...args) => expect(() => devAllocationYear(args, 'UTC')).toThrow('Usage'),
);
