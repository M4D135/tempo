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

const EXPECTED_SIGN: Partial<Record<BalanceTransactionType, 1 | -1>> = {
  ALLOCATION: 1,
  ACCRUAL: 1,
  CARRYOVER: 1,
  MIGRATION: 1,
  RESTITUTION: 1,
  RESERVATION: -1,
  RESERVATION_RELEASE: 1,
  CONSUMPTION: -1,
  EXPIRATION: -1,
  CARRYOVER_OUT: -1,
};

export class LedgerError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

/** Vérifie qu'une transaction respecte la convention de signe et la granularité 0,5. */
export function validateEntry(entry: LedgerEntry): void {
  if (!Number.isFinite(entry.quantity) || entry.quantity === 0) {
    throw new LedgerError('invalid_quantity', 'Quantité de transaction invalide.');
  }
  if (Math.round(entry.quantity * 2) !== entry.quantity * 2) {
    throw new LedgerError('invalid_granularity', 'La granularité des quantités est la demi-journée (0,5).');
  }
  const sign = EXPECTED_SIGN[entry.type];
  if (sign && Math.sign(entry.quantity) !== sign) {
    throw new LedgerError('invalid_sign', `Signe invalide pour une transaction ${entry.type}.`);
  }
}

export function summarize(entries: LedgerEntry[]): BalanceSummary {
  let entitled = 0;
  let adjusted = 0;
  let reservedNeg = 0;
  let consumedNeg = 0;
  let expiredNeg = 0;
  let carriedOutNeg = 0;
  let available = 0;

  for (const e of entries) {
    available += e.quantity;
    switch (e.type) {
      case 'ALLOCATION':
      case 'ACCRUAL':
      case 'CARRYOVER':
      case 'MIGRATION':
        entitled += e.quantity;
        break;
      case 'ADJUSTMENT':
        adjusted += e.quantity;
        break;
      case 'RESERVATION':
      case 'RESERVATION_RELEASE':
        reservedNeg += e.quantity;
        break;
      case 'CONSUMPTION':
      case 'RESTITUTION':
        consumedNeg += e.quantity;
        break;
      case 'EXPIRATION':
        expiredNeg += e.quantity;
        break;
      case 'CARRYOVER_OUT':
        carriedOutNeg += e.quantity;
        break;
    }
  }

  return {
    entitled,
    adjusted,
    // « + 0 » normalise le -0 de JavaScript
    reserved: -reservedNeg + 0,
    consumed: -consumedNeg + 0,
    expired: -expiredNeg + 0,
    carriedOut: -carriedOutNeg + 0,
    available,
  };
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
  const projected = summary.available - quantity;
  if (!policy.balanceRequired) return { ok: true, projected };
  if (projected >= 0) return { ok: true, projected };
  if (policy.allowNegative && projected >= -policy.negativeLimit) {
    return { ok: true, projected };
  }
  return {
    ok: false,
    code: policy.allowNegative ? 'negative_limit' : 'insufficient',
    projected,
  };
}

/** Constat L6 (défaut F3) : un exercice futur sans aucun droit (ni
 * allocation, ni acquisition, ni report, ni reprise) n'est pas encore
 * alimenté. Pas de report projeté : un refus sur ce compte doit le dire. */
export function isUnfundedFutureExercise(summary: Pick<BalanceSummary, 'entitled'>, accountYear: number, currentYear: number): boolean {
  return accountYear > currentYear && summary.entitled === 0;
}

export function unfundedExerciseMessage(year: number): string {
  return `Les droits ${year} de ce type ne sont pas encore attribués : la demande sera possible une fois ces droits crédités. Adressez-vous à l’administration des congés.`;
}
