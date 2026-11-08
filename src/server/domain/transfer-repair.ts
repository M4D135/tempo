// Réparation des demandes réattribuées par l'ancien offboarding (constats L2
// et R3). Décision 5 de David : les absences reviennent à la personne qui les
// a posées.
//
// Module PUR : aucune I/O. Pour une demande qui porte un transfert, il dit
// s'il faut la rendre à son auteur ou la laisser telle quelle, et pourquoi.
// Seul le cas couvert est rendu : le titulaire actuel est encore le
// destinataire de l'unique transfert, la personne d'origine existe dans la
// même organisation sans que son compte ait été supprimé, et rien d'autre ne
// dépend du titulaire (grand livre, pré-validation en attente, relais). Tout
// le reste se traite à la main.

import { TRANSFERRED_ON_OFFBOARD_EVENT, isTransferredOnOffboard } from './private-reason';

export { TRANSFERRED_ON_OFFBOARD_EVENT, TRANSFER_REVERTED_EVENT } from './private-reason';

export const TRANSFER_REVERTED_ACTION = 'leave_request.transfer_reverted';

/** Motifs pour lesquels une demande transférée est laissée telle quelle. */
export const TRANSFER_REPAIR_SKIP_REASONS = [
  // Déjà rendue : événement de retour, ou titulaire déjà la personne d'origine.
  'already_reverted',
  // Personne d'origine absente de l'événement ou introuvable.
  'origin_not_found',
  // Personne d'origine d'une autre organisation : jamais de demande hors tenant.
  'origin_other_organization',
  // Compte de la personne d'origine supprimé : identité anonymisée et textes
  // de ses demandes effacés (constat R5). Lui rendre une demande y
  // rattacherait des textes qui ont échappé à cet effacement.
  'origin_deleted',
  // Titulaire différent du destinataire du transfert, ou transferts successifs.
  'holder_changed',
  // Cas non couverts, à traiter à la main.
  'ledger_entries',
  'pending_approval',
  'handover',
] as const;

export type TransferRepairSkipReason = (typeof TRANSFER_REPAIR_SKIP_REASONS)[number];
export type TransferRepairSkipCounts = Record<TransferRepairSkipReason, number>;

export function emptySkipCounts(): TransferRepairSkipCounts {
  return Object.fromEntries(TRANSFER_REPAIR_SKIP_REASONS.map((reason) => [reason, 0])) as TransferRepairSkipCounts;
}

export interface TransferredRequestFacts {
  organizationId: string;
  /** Titulaire actuel de la demande. */
  userId: string;
  /** Événements de la demande, dans l'ordre chronologique. */
  events: ReadonlyArray<{ type: string; data?: unknown }>;
  /** Personne d'origine : son organisation et la suppression éventuelle de
   * son compte ; `null` si elle est introuvable. */
  origin: { organizationId: string; deleted: boolean } | null;
  ledgerEntries: number;
  pendingApprovalSteps: number;
  hasHandover: boolean;
}

export type TransferRepairDecision =
  | { action: 'revert'; holderId: string; authorId: string }
  | { action: 'skip'; reason: TransferRepairSkipReason };

function party(data: unknown, key: 'fromUserId' | 'toUserId'): string | null {
  if (!data || typeof data !== 'object') return null;
  const value = (data as Record<string, unknown>)[key];
  return typeof value === 'string' && value ? value : null;
}

const transfersOf = (events: TransferredRequestFacts['events']) =>
  events.filter((event) => event.type === TRANSFERRED_ON_OFFBOARD_EVENT);

/** Personne d'origine : celle que nomme le premier transfert, sinon `null`. */
export function transferOriginId(events: TransferredRequestFacts['events']): string | null {
  const first = transfersOf(events)[0];
  return first ? party(first.data, 'fromUserId') : null;
}

export function classifyTransferredRequest(facts: TransferredRequestFacts): TransferRepairDecision {
  const skip = (reason: TransferRepairSkipReason): TransferRepairDecision => ({ action: 'skip', reason });
  const transfers = transfersOf(facts.events);
  const authorId = transferOriginId(facts.events);
  if (!isTransferredOnOffboard(facts.events.map((event) => event.type)) || (authorId && facts.userId === authorId)) {
    return skip('already_reverted');
  }
  if (!authorId || !facts.origin) return skip('origin_not_found');
  if (facts.origin.organizationId !== facts.organizationId) return skip('origin_other_organization');
  if (facts.origin.deleted) return skip('origin_deleted');
  if (transfers.length !== 1 || facts.userId !== party(transfers[0].data, 'toUserId')) return skip('holder_changed');
  if (facts.ledgerEntries > 0) return skip('ledger_entries');
  if (facts.pendingApprovalSteps > 0) return skip('pending_approval');
  if (facts.hasHandover) return skip('handover');
  return { action: 'revert', holderId: facts.userId, authorId };
}
