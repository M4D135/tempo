// Clôture annuelle et règlement des exercices clos — logique pure.
//
// À la clôture, la somme d'un compte est ramenée à zéro :
//   somme > 0 : report sous plafond, expiration du reste ;
//   somme < 0 : dette transférée sur N+1 ;
//   somme = 0 : rien.
// Le règlement d'une transaction sur un compte clos suit le même ordre :
// remboursement de dette, report sous plafond, expiration du reste.

export interface CloseoutInput {
  /** Reliquat disponible au 31/12 (solde net du compte). */
  available: number;
  /** Plafond de report en jours. null = report illimité. */
  carryoverLimit: number | null;
}

export interface CloseoutResult {
  /** Quantité expirée (à poster en EXPIRATION sur l'année N, négative). */
  expired: number;
  /** Quantité reportée (à poster en CARRYOVER sur l'année N+1, positive). */
  carryover: number;
  /** Découvert reporté sur N+1 (positif). */
  debt: number;
}

/** Calcule le sort du reliquat à la clôture. Granularité 0,5 préservée. */
export function computeCloseout(input: CloseoutInput): CloseoutResult {
  const available = Math.round(input.available * 2) / 2;
  if (available < 0) return { expired: 0, carryover: 0, debt: Math.round(-available * 2) / 2 };
  if (available === 0) return { expired: 0, carryover: 0, debt: 0 };
  const carryover = input.carryoverLimit === null
    ? available
    : Math.min(available, Math.max(0, input.carryoverLimit));
  return {
    expired: Math.round((available - carryover) * 2) / 2,
    carryover: Math.round(carryover * 2) / 2,
    debt: 0,
  };
}

export interface SettlementPlanInput {
  /** Quantité ajoutée par la transaction sur le compte clos. */
  v: number;
  /** Dette transférée par la clôture qui reste à rembourser. */
  remainingDebt: number;
  /** Plafond de report appliqué par la clôture. null = illimité. */
  cap: number | null;
  /** Total déjà reporté sur N+1. */
  alreadyCarried: number;
}

export interface SettlementPlan {
  repay: number;
  carry: number;
  expire: number;
}

/** Calcule le règlement A4 d'un delta positif sur un compte clos. */
export function planSettlement(input: SettlementPlanInput): SettlementPlan {
  const v = Math.round(input.v * 2) / 2;
  if (v <= 0) return { repay: 0, carry: 0, expire: 0 };
  const repay = Math.round(Math.min(v, Math.max(0, input.remainingDebt)) * 2) / 2;
  const afterRepay = v - repay;
  const cap = input.cap === null ? null : Math.max(0, input.cap);
  const already = Math.max(0, input.alreadyCarried);
  const carry = cap === null
    ? afterRepay
    : Math.max(0, Math.min(afterRepay, cap - already));
  const expire = Math.max(0, v - repay - carry);
  return {
    repay: Math.round(repay * 2) / 2,
    carry: Math.round(carry * 2) / 2,
    expire: Math.round(expire * 2) / 2,
  };
}
