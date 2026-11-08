import { describe, expect, it } from 'vitest';
import { canSeeTemporaryContract, temporaryFilterActive, visibleTemporaryContract } from '@/server/domain/temporary-contract';

describe('visibilité du contrat temporaire', () => {
  it('réservée à l’encadrement et à l’administration', () => {
    expect(canSeeTemporaryContract(new Set(['user.manage']))).toBe(true);
    expect(canSeeTemporaryContract(new Set(['request.view.all']))).toBe(true);
    expect(canSeeTemporaryContract(new Set(['request.approve.team']))).toBe(true);
    expect(canSeeTemporaryContract(new Set(['request.approve.any']))).toBe(true);
    expect(canSeeTemporaryContract(new Set(['request.create.self', 'calendar.view.team', 'request.view.team']))).toBe(false);
    expect(canSeeTemporaryContract(new Set())).toBe(false);
    expect(canSeeTemporaryContract(null)).toBe(false);
  });

  it('ne transmet jamais le statut à un lecteur non autorisé', () => {
    expect(visibleTemporaryContract(true, true)).toBe(true);
    expect(visibleTemporaryContract(true, false)).toBe(false);
    expect(visibleTemporaryContract(false, true)).toBe(false);
    expect(visibleTemporaryContract(null, true)).toBe(false);
  });
});

describe('filtre « Contrat temporaire » de la liste d’administration', () => {
  it('reste actif tant qu’il reste des comptes concernés', () => {
    expect(temporaryFilterActive({ onlyTemporary: true, temporaryCount: 3 })).toBe(true);
    expect(temporaryFilterActive({ onlyTemporary: false, temporaryCount: 3 })).toBe(false);
  });

  it('s’éteint quand le dernier compte concerné disparaît, sans se réactiver seul', () => {
    expect(temporaryFilterActive({ onlyTemporary: true, temporaryCount: 0 })).toBe(false);
    // Le compte temporaire suivant créé ne doit pas retrouver un filtre actif :
    // l'écran réinitialise onlyTemporary dès que temporaryCount retombe à 0.
    expect(temporaryFilterActive({ onlyTemporary: false, temporaryCount: 1 })).toBe(false);
  });
});
