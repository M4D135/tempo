// Relecture du constat U3 : les refus doivent rester dans l'état du formulaire,
// avec la saisie conservée, jamais une exception vers l'écran d'erreur.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ updateLeaveRules: vi.fn(), revalidatePath: vi.fn(), checkPermission: vi.fn() }));

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock('@/server/auth', () => ({ requireUser: async () => ({ id: 'user-a', organizationId: 'org-a' }) }));
vi.mock('@/server/acl/engine', () => ({ checkPermission: mocks.checkPermission }));
vi.mock('@/server/services/leave-rules', () => ({ updateLeaveRules: mocks.updateLeaveRules }));

import { updateLeaveRulesAction } from '@/app/(app)/admin/regles-conges/actions';
import { DomainError } from '@/server/services/errors';

function rulesForm() {
  const form = new FormData();
  form.set('sickCarryoverRegime', 'AGREEMENT');
  form.set('sickCarryoverReference', 'Accord');
  form.set('splittingRegime', 'NOT_DEFINED');
  form.set('splittingReference', '');
  form.set('departureOrderRegime', 'NOT_DEFINED');
  form.set('departureOrderReference', '');
  form.set('dayUnit', 'OUVRABLES');
  form.set('confirm', 'on');
  return form;
}

describe('enregistrement des règles de congés : refus dans le formulaire', () => {
  beforeEach(() => {
    mocks.updateLeaveRules.mockReset();
    mocks.revalidatePath.mockReset();
    mocks.checkPermission.mockReset();
    mocks.checkPermission.mockResolvedValue(true);
  });

  it('refuse sans permission', async () => {
    mocks.checkPermission.mockResolvedValue(false);
    await expect(updateLeaveRulesAction({}, rulesForm())).resolves.toMatchObject({ error: 'Définir les règles de congés demande le droit correspondant.' });
    expect(mocks.updateLeaveRules).not.toHaveBeenCalled();
  });

  it('rend un refus métier avec la saisie conservée', async () => {
    mocks.updateLeaveRules.mockRejectedValue(new DomainError('confirmation_required', 'Confirmez le changement des règles de congés applicables.'));
    await expect(updateLeaveRulesAction({}, rulesForm())).resolves.toMatchObject({
      error: 'Confirmez le changement des règles de congés applicables.',
      values: { sickCarryoverRegime: 'AGREEMENT', dayUnit: 'OUVRABLES' },
    });
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it('laisse passer une erreur technique inattendue', async () => {
    mocks.updateLeaveRules.mockRejectedValue(new Error('panne'));
    await expect(updateLeaveRulesAction({}, rulesForm())).rejects.toThrow('panne');
  });

  it('confirme un enregistrement réussi', async () => {
    mocks.updateLeaveRules.mockResolvedValue({ changed: true });
    await expect(updateLeaveRulesAction({}, rulesForm())).resolves.toEqual({ ok: true });
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/admin/regles-conges');
  });
});
