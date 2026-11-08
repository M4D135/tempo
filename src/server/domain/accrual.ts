import { addDays, assertISODate } from '@/lib/dates';

/** Une acquisition par mois civil, indépendamment du jour d’exécution du job
 * et des éventuels changements de période comptable au milieu de ce mois. */
export function monthlyAccrualPeriod(effectiveDate: string) {
  assertISODate(effectiveDate);
  const month = effectiveDate.slice(0, 7);
  const start = `${month}-01`;
  const endExclusive = `${addDays(start, 32).slice(0, 7)}-01`;
  return { month, start, endExclusive };
}

export const ACCRUAL_CATCHUP_MAX_MONTHS = 12;
export const ACCRUAL_CATCHUP_MAX_ROWS = 500;
export interface AccrualCatchupInput { fromMonth: string; toMonth: string; userId?: string; leaveTypeId?: string }

/** Plage explicite bornée ; le job courant ne l’appelle jamais. */
export function accrualCatchupMonths(input: AccrualCatchupInput, latestMonth: string) {
  const valid = (value: unknown): value is string => typeof value === 'string' && /^(19[7-9]\d|[2-9]\d{3})-(0[1-9]|1[0-2])$/.test(value);
  if (!valid(input?.fromMonth) || !valid(input?.toMonth) || !valid(latestMonth)) throw new Error('Choisissez deux mois valides, à partir de 1970.');
  if (input.fromMonth > input.toMonth || input.toMonth > latestMonth) throw new Error('La plage doit être chronologique et ne pas dépasser le mois courant.');
  const ordinal = (value: string) => Number(value.slice(0, 4)) * 12 + Number(value.slice(5)) - 1;
  const length = ordinal(input.toMonth) - ordinal(input.fromMonth) + 1;
  if (length > ACCRUAL_CATCHUP_MAX_MONTHS) throw new Error('Limitez chaque rattrapage à douze mois.');
  for (const id of [input.userId, input.leaveTypeId]) if (id !== undefined && (typeof id !== 'string' || !id.length || id.length > 128)) throw new Error('Sélection de compte invalide.');
  return Array.from({ length }, (_, offset) => {
    const index = ordinal(input.fromMonth) + offset;
    return `${String(Math.floor(index / 12)).padStart(4, '0')}-${String(index % 12 + 1).padStart(2, '0')}`;
  });
}
