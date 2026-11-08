// Relecture du rapport G §12 : la période de congés s'enregistre désormais dans
// une transaction sérialisable sous le verrou d'organisation. Un conflit de
// concurrence épuisé (409) ou une organisation introuvable doivent rester des
// refus dans l'état du formulaire, saisie conservée (constat U3), jamais une
// exception vers l'écran d'erreur.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ withSerializable: vi.fn(), revalidatePath: vi.fn() }));

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock('@/server/db', () => ({ db: {} }));
vi.mock('@/server/auth', () => ({ requireUser: async () => ({ id: 'user-a', organizationId: 'org-a' }) }));
vi.mock('@/server/acl/engine', () => ({ checkPermission: async () => true }));
vi.mock('@/server/services/audit', () => ({ audit: vi.fn() }));
vi.mock('@/server/services/transactions', () => ({ withSerializable: mocks.withSerializable }));

import { updateLeavePeriodAction } from '@/app/(app)/admin/periode-conges/actions';
import { DomainError, notFound } from '@/server/services/errors';

function periodForm() {
  const form = new FormData();
  form.set('startMonth', '1');
  form.set('startDay', '1');
  form.set('inactivityProjectionMonths', '4');
  return form;
}

describe('enregistrement de la période de congés : refus dans le formulaire', () => {
  beforeEach(() => {
    mocks.withSerializable.mockReset();
    mocks.revalidatePath.mockReset();
  });

  it('rend le conflit de concurrence épuisé comme un refus, saisie conservée', async () => {
    mocks.withSerializable.mockRejectedValue(new DomainError('concurrent_update', 'Trop d’opérations simultanées sur ces données. Réessayez dans un instant.', 409));
    await expect(updateLeavePeriodAction({}, periodForm())).resolves.toEqual({
      error: 'Trop d’opérations simultanées sur ces données. Réessayez dans un instant.',
      values: { startMonth: '1', startDay: '1', inactivityProjectionMonths: '4' },
    });
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it('rend une organisation introuvable comme un refus', async () => {
    mocks.withSerializable.mockRejectedValue(notFound('Organisation'));
    await expect(updateLeavePeriodAction({}, periodForm())).resolves.toMatchObject({ error: 'Organisation introuvable.' });
  });

  it('laisse passer une erreur technique inattendue', async () => {
    mocks.withSerializable.mockRejectedValue(new Error('panne'));
    await expect(updateLeavePeriodAction({}, periodForm())).rejects.toThrow('panne');
  });

  it('confirme un enregistrement réussi', async () => {
    mocks.withSerializable.mockResolvedValue(undefined);
    await expect(updateLeavePeriodAction({}, periodForm())).resolves.toEqual({ ok: true });
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/admin/periode-conges');
  });
});
