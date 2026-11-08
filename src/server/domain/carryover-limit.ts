/** Plafond de report à la clôture : null = report illimité, 0 = aucun report.
 * Rend le message à afficher, ou null si la valeur est acceptable. */
export function carryoverLimitError(value: number | null): string | null {
  if (value === null) return null;
  if (!Number.isFinite(value) || value < 0 || value > 365 || Math.round(value * 2) !== value * 2) {
    return 'Plafond de report invalide : laissez vide pour un report illimité, ou indiquez de 0 à 365 jours par pas de 0,5.';
  }
  return null;
}
