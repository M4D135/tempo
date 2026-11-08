import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DomainError } from '@/server/services/errors';

const mocks = vi.hoisted(() => ({ requireFeature: vi.fn(), legacyFeature: vi.fn(), featureState: vi.fn(), messageCreate: vi.fn() }));
const tx = { message: { create: mocks.messageCreate } };
vi.mock('@/server/services/feature-configuration', () => ({ requireFeatureEnabled: mocks.requireFeature, setLegacyFeatureEnabled: mocks.legacyFeature, getFeatureState: mocks.featureState }));
vi.mock('@/server/services/transactions', () => ({ withSerializable: async (callback: (client: typeof tx) => unknown) => callback(tx) }));
import { getMessagingEnabled, sendMessage, setMessagingEnabled } from '@/server/services/messages';
const sender = { id: 'user-a', organizationId: 'org-a', firstName: 'Alex', lastName: 'Martin', displayName: null };

describe('messagerie : pont vers la configuration commune', () => {
  beforeEach(() => { vi.resetAllMocks(); });
  it('bloque avant toute écriture quand la configuration commune est désactivée', async () => {
    mocks.requireFeature.mockRejectedValue(new DomainError('feature_disabled', 'Messagerie désactivée.', 403));
    await expect(sendMessage(sender as never, { recipientId: 'user-b', subject: 'Salut', body: 'Coucou' })).rejects.toMatchObject({ code: 'feature_disabled', status: 403 });
    expect(mocks.requireFeature).toHaveBeenCalledWith(tx, 'org-a', 'messaging');
    expect(mocks.messageCreate).not.toHaveBeenCalled();
  });
  it('propage le refus d’autorisation de configuration sans utiliser isSuperAdmin fourni', async () => {
    mocks.legacyFeature.mockRejectedValue(new DomainError('forbidden', 'Refusé', 403));
    await expect(setMessagingEnabled({ ...sender, isSuperAdmin: true }, true)).rejects.toMatchObject({ status: 403 });
  });
  it('utilise une seule autorité pour le basculement et la lecture', async () => {
    mocks.featureState.mockResolvedValue({ enabled: { messaging: false } });
    await setMessagingEnabled(sender, false);
    expect(mocks.legacyFeature).toHaveBeenCalledWith(sender, 'messaging', false);
    expect(await getMessagingEnabled('org-a')).toBe(false);
    expect(mocks.featureState).toHaveBeenCalledWith('org-a');
  });
});
