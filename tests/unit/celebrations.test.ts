import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  checkPermission: vi.fn(),
  organizationFindUnique: vi.fn(),
  organizationUpdate: vi.fn(),
  audit: vi.fn(),
}));

// Rapport G §12 : l'écriture passe par une transaction qui verrouille la
// ligne Organization ($queryRaw) puis relit settings.
vi.mock('@/server/db', () => {
  const client = {
    organization: {
      findUnique: mocks.organizationFindUnique,
      update: mocks.organizationUpdate,
    },
    $queryRaw: async () => [{ id: 'org-a' }],
  };
  return { db: { ...client, $transaction: (run: (tx: typeof client) => unknown) => run(client) } };
});
vi.mock('@/server/acl/engine', () => ({
  checkPermission: mocks.checkPermission,
}));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));

import {
  DEFAULT_CELEBRATION_SETTINGS,
  getCelebrationSettings,
  setCelebrationSettings,
} from '@/server/services/celebrations';

const actor = { id: 'admin-a', organizationId: 'org-a' };

describe('réglages de célébration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.audit.mockResolvedValue(undefined);
  });

  it('sert les défauts sans réglage, et retombe dessus si la valeur est corrompue', async () => {
    mocks.organizationFindUnique.mockResolvedValue({ settings: {} });
    expect(await getCelebrationSettings('org-a')).toEqual(DEFAULT_CELEBRATION_SETTINGS);

    mocks.organizationFindUnique.mockResolvedValue({
      settings: { celebrations: { birthdayEmoji: 'un texte entier', seasonDensity: 'x' } },
    });
    expect((await getCelebrationSettings('org-a')).birthdayEmoji).toBe('🎂');
  });

  it('accepte un emoji, une couleur et des choix valides', async () => {
    mocks.organizationFindUnique.mockResolvedValue({ settings: {} });
    mocks.organizationUpdate.mockResolvedValue({});
    mocks.checkPermission.mockResolvedValue(true);
    const saved = await setCelebrationSettings(actor, {
      birthdayEmoji: '🥳',
      birthdayColor: '#AbC',
      birthdayTeamAlert: false,
      seasonDensity: 'subtle',
    });
    expect(saved).toMatchObject({
      birthdayEmoji: '🥳',
      birthdayColor: '#aabbcc',
      birthdayTeamAlert: false,
      seasonDensity: 'subtle',
      birthdaySelfCard: true,
    });
    expect(mocks.organizationUpdate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        settings: expect.objectContaining({ celebrations: saved }),
      }),
    }));
    // L'audit est écrit dans la transaction de l'écriture.
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'celebrations.update',
    }), expect.anything());
  });

  it('rejette emoji multiple, texte et couleurs invalides', async () => {
    mocks.checkPermission.mockResolvedValue(true);
    await expect(setCelebrationSettings(actor, { birthdayEmoji: '🎂🎂' }))
      .rejects.toMatchObject({ code: 'invalid_emoji' });
    await expect(setCelebrationSettings(actor, { birthdayEmoji: 'joyeux anniversaire' }))
      .rejects.toMatchObject({ code: 'invalid_emoji' });
    await expect(setCelebrationSettings(actor, { birthdayColor: 'rouge' }))
      .rejects.toMatchObject({ code: 'invalid_color' });
  });

  it('réserve les réglages à l’administration', async () => {
    mocks.checkPermission.mockResolvedValue(false);
    await expect(setCelebrationSettings(actor, { seasonsEnabled: false }))
      .rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(mocks.organizationUpdate).not.toHaveBeenCalled();
  });
});
