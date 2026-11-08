// Écran d'administration de l'identité : l'autorisation est vérifiée CÔTÉ SERVEUR
// et le tenant vient toujours de l'acteur, jamais du navigateur.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireAllPermissions: vi.fn(),
  provisionDevLocalAdmin: vi.fn(),
  identityTransitionSummary: vi.fn(),
  revalidatePath: vi.fn(),
}));

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock('@/server/acl/engine', () => ({ requireAllPermissions: mocks.requireAllPermissions }));
vi.mock('@/server/services/dev-admin', () => ({ provisionDevLocalAdmin: mocks.provisionDevLocalAdmin }));
vi.mock('@/server/services/identity-admin', () => ({ identityTransitionSummary: mocks.identityTransitionSummary }));

import { provisionDevAdminAction, testAuthorityAction } from '@/app/(app)/admin/identite/actions';
import { DomainError } from '@/server/services/errors';

const actor = { id: 'user-admin', organizationId: 'org-a', email: 'a@corp.fr' };

describe('écran admin — identité commune', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAllPermissions.mockResolvedValue(actor);
  });

  it('un compte sans les droits ne peut pas provisionner le compte admin local', async () => {
    mocks.requireAllPermissions.mockRejectedValue(new DomainError('forbidden', 'Droits insuffisants.', 403));
    const result = await provisionDevAdminAction();
    expect(result).toEqual({ status: 'error', message: 'Droits insuffisants.' });
    expect(mocks.requireAllPermissions).toHaveBeenCalledWith(['user.manage', 'role.manage']);
    expect(mocks.provisionDevLocalAdmin).not.toHaveBeenCalled();
  });

  it('le provisionnement utilise l’organisation de l’acteur, jamais une valeur du client', async () => {
    mocks.provisionDevLocalAdmin.mockResolvedValue({ ok: true, created: true, message: 'Compte créé.' });
    const result = await provisionDevAdminAction();
    expect(result).toEqual({ status: 'success', message: 'Compte créé.' });
    expect(mocks.provisionDevLocalAdmin).toHaveBeenCalledWith({ id: actor.id, organizationId: 'org-a' });
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/admin/identite');
  });

  it('une erreur métier remonte un message actionnable, sans détail technique', async () => {
    mocks.provisionDevLocalAdmin.mockRejectedValue(new DomainError('dev_admin_secret', 'Aucun mot de passe n’est configuré.', 503));
    const result = await provisionDevAdminAction();
    expect(result).toEqual({ status: 'error', message: 'Aucun mot de passe n’est configuré.' });
  });

  it('une erreur inattendue n’est pas masquée en succès', async () => {
    mocks.provisionDevLocalAdmin.mockRejectedValue(new Error('P2002: colonne manquante'));
    await expect(provisionDevAdminAction()).rejects.toThrow('P2002');
  });

  it('la sonde d’autorité exige les droits et ne fuit ni secret ni URL technique', async () => {
    mocks.requireAllPermissions.mockRejectedValue(new DomainError('forbidden', 'Droits insuffisants.', 403));
    expect(await testAuthorityAction()).toEqual({ status: 'error', message: 'Droits insuffisants.' });
    expect(mocks.identityTransitionSummary).not.toHaveBeenCalled();

    mocks.requireAllPermissions.mockResolvedValue(actor);
    mocks.identityTransitionSummary.mockResolvedValue({
      mode: 'shared', host: false, totalAccounts: 12, linkedAccounts: 3, unlinkedAccounts: 9,
      unlinkedSample: [], authorityReachable: false,
    });
    const result = await testAuthorityAction();
    expect(result.status).toBe('error');
    const message = 'message' in result ? result.message : '';
    expect(message).toMatch(/injoignable/i);
    expect(message).not.toMatch(/https?:\/\//);
    expect(message).not.toMatch(/token|Bearer|127\.0\.0\.1/i);
    expect(mocks.identityTransitionSummary).toHaveBeenCalledWith('org-a', { probe: true });
  });

  it('mode local : la sonde explique qu’aucune autorité commune n’est active', async () => {
    mocks.identityTransitionSummary.mockResolvedValue({
      mode: 'local', host: false, totalAccounts: 4, linkedAccounts: 0, unlinkedAccounts: 4,
      unlinkedSample: [], authorityReachable: null,
    });
    const result = await testAuthorityAction();
    expect(result.status).toBe('success');
    expect('message' in result ? result.message : '').toMatch(/aucune autorité/i);
  });
});
