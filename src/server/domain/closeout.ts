import { tempo } from '@/server/tempo';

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
  return tempo('computeCloseout', [input.available, input.carryoverLimit]);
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
  return tempo('planSettlement', [input.v, input.remainingDebt, input.cap, input.alreadyCarried]);
}
