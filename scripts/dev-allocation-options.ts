import { todayISO } from '../src/lib/dates';

export function devAllocationYear(args: readonly string[], timeZone: string, now = new Date()): number {
  if (args.length === 0) return Number(todayISO(timeZone, now).slice(0, 4));
  if (args.length !== 2 || args[0] !== '--year' || !/^\d{4}$/.test(args[1]) || Number(args[1]) < 1) {
    throw new Error('Usage : pnpm exec tsx scripts/dev-allocate.ts [--year AAAA] (0001 à 9999).');
  }
  return Number(args[1]);
}
