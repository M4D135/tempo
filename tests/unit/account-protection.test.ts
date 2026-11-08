import { describe, expect, it } from 'vitest';
import { canManageProtectedAccount } from '@/server/domain/account-protection';

describe('protection des comptes plateforme', () => {
  it('interdit à un administrateur tenant de modifier un super-administrateur', () => {
    expect(canManageProtectedAccount(false, true)).toBe(false);
  });

  it('autorise les comptes ordinaires et les opérations entre super-administrateurs', () => {
    expect(canManageProtectedAccount(false, false)).toBe(true);
    expect(canManageProtectedAccount(true, true)).toBe(true);
  });
});
