import { tempo } from '@/server/tempo';

/** Plafond de report à la clôture : null = report illimité, 0 = aucun report.
 * Rend le message à afficher, ou null si la valeur est acceptable. */
export function carryoverLimitError(value: number | null): string | null {
  return tempo('carryoverLimitError', value === null || Number.isFinite(value) ? value : -1);
}
