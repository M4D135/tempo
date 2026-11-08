import { describe, expect, it } from 'vitest';
import {
  canRequestHandover, canRespondToHandover, effectiveHandoverStatus,
  sameHandoverScope, shouldInvalidateHandover,
  type HandoverRequest, type HandoverSnapshot,
} from '@/server/domain/handover';

const request: HandoverRequest = {
  userId: 'owner',
  startDate: '2027-03-08', endDate: '2027-03-12', startPart: 'FULL', endPart: 'FULL',
  backupUserId: 'relay', handoverNote: 'Suivre le dossier partagé.', status: 'PENDING',
};
const handover: HandoverSnapshot = { ...request, status: 'REQUESTED', version: 1 };

describe('confirmation explicite du relais', () => {
  it('attend une réponse au lieu de considérer le choix du relais comme un accord', () => {
    expect(effectiveHandoverStatus(handover, request)).toBe('REQUESTED');
    expect(canRespondToHandover(handover, request, '2027-03-01')).toBe(true);
  });

  it.each(['APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'])('conserve un accord lors du changement de statut %s sans changement de portée', (status) => {
    const after = { ...request, status };
    expect(shouldInvalidateHandover(request, after)).toBe(false);
    expect(effectiveHandoverStatus({ ...handover, status: 'ACCEPTED' }, after)).toBe('ACCEPTED');
  });

  it.each([
    { startDate: '2027-03-09' }, { endDate: '2027-03-11' },
    { startPart: 'AFTERNOON' as const }, { endPart: 'MORNING' as const },
    { backupUserId: 'someone-else' }, { backupUserId: null },
    { handoverNote: 'Un autre dossier à suivre.' },
  ])('invalide l’accord dès qu’un élément accepté change : %j', (change) => {
    const after = { ...request, ...change };
    expect(sameHandoverScope(request, after)).toBe(false);
    expect(shouldInvalidateHandover(request, after)).toBe(true);
    expect(effectiveHandoverStatus({ ...handover, status: 'ACCEPTED' }, after)).toBe('INVALIDATED');
    expect(canRespondToHandover(handover, after, '2027-03-01')).toBe(false);
  });

  it.each(['CANCELLED', 'REJECTED'])('retire la confirmation quand la demande est %s', (status) => {
    const after = { ...request, status };
    expect(shouldInvalidateHandover(request, after)).toBe(true);
    expect(effectiveHandoverStatus({ ...handover, status: 'ACCEPTED' }, after)).toBe('INVALIDATED');
  });

  it('ne réactive pas une ancienne confirmation si les dates reviennent à leur valeur initiale', () => {
    expect(effectiveHandoverStatus({ ...handover, status: 'INVALIDATED' }, request)).toBe('INVALIDATED');
  });

  it('retire l’accord lors du transfert de la demande vers un autre propriétaire', () => {
    expect(shouldInvalidateHandover(request, { ...request, userId: 'new-owner' })).toBe(true);
  });

  it.each(['ACCEPTED', 'DECLINED', 'INVALIDATED'] as const)('une réponse %s ne peut pas être écrasée par un autre clic', (status) => {
    expect(canRespondToHandover({ ...handover, status }, request, '2027-03-01')).toBe(false);
  });

  it('ne sollicite ni brouillon, ni demande à corriger, ni absence terminée, ni personne absente de la portée', () => {
    expect(canRequestHandover({ ...request, status: 'DRAFT' }, '2027-03-01')).toBe(false);
    expect(canRequestHandover({ ...request, status: 'CHANGES_REQUESTED' }, '2027-03-01')).toBe(false);
    expect(canRequestHandover(request, '2027-03-13')).toBe(false);
    expect(canRequestHandover({ ...request, backupUserId: null }, '2027-03-01')).toBe(false);
    expect(canRequestHandover(request, '2027-03-12')).toBe(true);
  });
});
