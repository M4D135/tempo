import { tempo } from '@/server/tempo';

// Grand livre de soldes : transactions immuables, solde = somme signée.
// Conventions de signe :
//   ALLOCATION / ACCRUAL / CARRYOVER / MIGRATION / RESTITUTION  → positif
//   RESERVATION / CONSUMPTION / EXPIRATION / CARRYOVER_OUT      → négatif
//   RESERVATION_RELEASE                                         → positif
//   ADJUSTMENT                                                  → signé librement
// À l'approbation : RESERVATION_RELEASE (+q) puis CONSUMPTION (−q).
// Au rejet / à l'annulation d'une demande en attente : RESERVATION_RELEASE (+q).

export type BalanceTransactionType =
  | 'ALLOCATION'
  | 'ACCRUAL'
  | 'CARRYOVER'
  | 'ADJUSTMENT'
  | 'RESERVATION'
  | 'RESERVATION_RELEASE'
  | 'CONSUMPTION'
  | 'RESTITUTION'
  | 'EXPIRATION'
  | 'MIGRATION'
  | 'CARRYOVER_OUT';

export interface LedgerEntry {
  type: BalanceTransactionType;
  quantity: number; // signe porté par la valeur
}

export interface BalanceSummary {
  /** Droits acquis : allocations + acquisitions + reports + migrations. */
  entitled: number;
  /** Somme des ajustements manuels (signés). */
  adjusted: number;
  /** Quantité actuellement réservée par des demandes en attente (positif). */
  reserved: number;
  /** Quantité consommée par des demandes approuvées, nette des restitutions (positif). */
  consumed: number;
  /** Quantité expirée (positif). */
  expired: number;
  /** Quantité sortie vers l'exercice suivant à la clôture (positif). */
  carriedOut: number;
  /** Disponible = somme signée de toutes les transactions. */
  available: number;
}

export class LedgerError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

/** Vérifie qu'une transaction respecte la convention de signe et la granularité 0,5. */
export function validateEntry(entry: LedgerEntry): void {
  // JSON convertirait les nombres non finis en null.
  const quantity = Number.isFinite(entry.quantity) ? entry.quantity : 0;
  tempo('validateEntry', { type: entry.type, quantity }, LedgerError);
}

export function summarize(entries: LedgerEntry[]): BalanceSummary {
  return tempo('summarize', entries);
}

/**
 * Une demande de `quantity` jours peut-elle être posée sur ce solde ?
 * Retourne la raison du refus, ou null si c'est possible.
 */
export function checkSufficiency(
  summary: BalanceSummary,
  quantity: number,
  policy: { balanceRequired: boolean; allowNegative: boolean; negativeLimit: number },
): { ok: boolean; code?: 'insufficient' | 'negative_limit'; projected: number } {
  return tempo('checkSufficiency', [summary.available, quantity, policy]);
}

/** Constat L6 (défaut F3) : un exercice futur sans aucun droit (ni
 * allocation, ni acquisition, ni report, ni reprise) n'est pas encore
 * alimenté. Pas de report projeté : un refus sur ce compte doit le dire. */
export function isUnfundedFutureExercise(summary: Pick<BalanceSummary, 'entitled'>, accountYear: number, currentYear: number): boolean {
  return tempo('isUnfundedFutureExercise', [summary.entitled, accountYear, currentYear]);
}

export function unfundedExerciseMessage(year: number): string {
  return `Les droits ${year} de ce type ne sont pas encore attribués : la demande sera possible une fois ces droits crédités. Adressez-vous à l’administration des congés.`;
}
