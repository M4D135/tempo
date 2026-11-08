// Décision 5 (constats L2 et R3) : les demandes réattribuées par l'ancien
// offboarding reviennent à la personne qui les a posées. Seul le cas couvert
// est rendu ; tout le reste est compté et laissé tel quel.
import { describe, expect, it } from 'vitest';
import {
  TRANSFER_REPAIR_SKIP_REASONS, classifyTransferredRequest, emptySkipCounts, transferOriginId,
  type TransferredRequestFacts,
} from '@/server/domain/transfer-repair';

const transfer = (fromUserId: unknown, toUserId: unknown) => ({ type: 'transferred_on_offboard', data: { fromUserId, toUserId } });
const reverted = (fromUserId: string, toUserId: string) => ({ type: 'transfer_reverted', data: { fromUserId, toUserId } });

const facts = (overrides: Partial<TransferredRequestFacts> = {}): TransferredRequestFacts => ({
  organizationId: 'org',
  userId: 'chef',
  events: [{ type: 'created' }, { type: 'approved' }, transfer('partant', 'chef')],
  origin: { organizationId: 'org', deleted: false },
  ledgerEntries: 0,
  pendingApprovalSteps: 0,
  hasHandover: false,
  ...overrides,
});

describe('réparation des demandes transférées par l’ancien offboarding (décision 5)', () => {
  it('rend au partant la demande que détient encore le destinataire du transfert', () => {
    expect(classifyTransferredRequest(facts())).toEqual({ action: 'revert', holderId: 'chef', authorId: 'partant' });
  });

  it('nomme la personne d’origine du premier transfert, ou rien si l’événement ne la nomme pas', () => {
    expect(transferOriginId(facts().events)).toBe('partant');
    expect(transferOriginId([transfer('partant', 'chef'), transfer('chef', 'autre')])).toBe('partant');
    expect(transferOriginId([{ type: 'transferred_on_offboard', data: null }])).toBeNull();
    expect(transferOriginId([transfer('', 'chef')])).toBeNull();
    expect(transferOriginId([transfer(42, 'chef')])).toBeNull();
    expect(transferOriginId([{ type: 'created' }])).toBeNull();
  });

  it('une demande déjà rendue n’est jamais modifiée une seconde fois', () => {
    // Événement de retour postérieur au transfert.
    expect(classifyTransferredRequest(facts({ userId: 'partant',
      events: [transfer('partant', 'chef'), reverted('chef', 'partant')] })))
      .toEqual({ action: 'skip', reason: 'already_reverted' });
    // Rendue à la main, sans événement : le titulaire est déjà la personne d'origine.
    expect(classifyTransferredRequest(facts({ userId: 'partant' })))
      .toEqual({ action: 'skip', reason: 'already_reverted' });
    // L'ordre de lecture des événements ne change pas la conclusion.
    expect(classifyTransferredRequest(facts({ userId: 'partant',
      events: [reverted('chef', 'partant'), transfer('partant', 'chef')] })))
      .toEqual({ action: 'skip', reason: 'already_reverted' });
  });

  it('ne rend rien à une personne introuvable ou d’une autre organisation', () => {
    expect(classifyTransferredRequest(facts({ origin: null })))
      .toEqual({ action: 'skip', reason: 'origin_not_found' });
    expect(classifyTransferredRequest(facts({ events: [transfer(null, 'chef')] })))
      .toEqual({ action: 'skip', reason: 'origin_not_found' });
    expect(classifyTransferredRequest(facts({ origin: { organizationId: 'autre-org', deleted: false } })))
      .toEqual({ action: 'skip', reason: 'origin_other_organization' });
  });

  it('ne rend rien à un compte supprimé : son identité est anonymisée et ses textes effacés (relecture)', () => {
    expect(classifyTransferredRequest(facts({ origin: { organizationId: 'org', deleted: true } })))
      .toEqual({ action: 'skip', reason: 'origin_deleted' });
    expect(classifyTransferredRequest(facts({ origin: { organizationId: 'org', deleted: false } })))
      .toEqual({ action: 'revert', holderId: 'chef', authorId: 'partant' });
  });

  it('laisse une demande dont le titulaire a changé depuis le transfert', () => {
    expect(classifyTransferredRequest(facts({ userId: 'autre' })))
      .toEqual({ action: 'skip', reason: 'holder_changed' });
    expect(classifyTransferredRequest(facts({ events: [transfer('partant', null)] })))
      .toEqual({ action: 'skip', reason: 'holder_changed' });
    // Transferts successifs : le destinataire final n'est pas celui du premier.
    expect(classifyTransferredRequest(facts({ userId: 'autre',
      events: [transfer('partant', 'chef'), transfer('chef', 'autre')] })))
      .toEqual({ action: 'skip', reason: 'holder_changed' });
    expect(classifyTransferredRequest(facts({ userId: 'chef',
      events: [transfer('partant', 'chef'), transfer('chef', 'autre'), transfer('autre', 'chef')] })))
      .toEqual({ action: 'skip', reason: 'holder_changed' });
  });

  it('laisse à traiter à la main les demandes liées au grand livre, à une pré-validation en attente ou à un relais', () => {
    expect(classifyTransferredRequest(facts({ ledgerEntries: 1 })))
      .toEqual({ action: 'skip', reason: 'ledger_entries' });
    expect(classifyTransferredRequest(facts({ pendingApprovalSteps: 2 })))
      .toEqual({ action: 'skip', reason: 'pending_approval' });
    expect(classifyTransferredRequest(facts({ hasHandover: true })))
      .toEqual({ action: 'skip', reason: 'handover' });
  });

  it('compte chaque motif, à zéro par défaut, sans rien de personnel', () => {
    const counts = emptySkipCounts();
    expect(Object.keys(counts)).toEqual([...TRANSFER_REPAIR_SKIP_REASONS]);
    expect(Object.values(counts).every((count) => count === 0)).toBe(true);
    expect(emptySkipCounts()).not.toBe(counts);
  });
});
