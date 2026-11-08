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
vi.mock('@/server/acl/engine', () => ({ checkPermission: mocks.checkPermission }));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));

import {
  getSsoSettingsView,
  normalizeSsoSettings,
  setSsoSettings,
} from '@/server/services/sso-settings';
import { oidcConfigurationFromEnv, resolveOidcConfiguration } from '@/server/oidc';

const actor = { id: 'admin-a', organizationId: 'org-a' };
const baseEnv = { ...process.env };

describe('validation des réglages SSO', () => {
  it('exige https, openid dans les scopes, et la complétude pour activer', () => {
    expect(normalizeSsoSettings({
      enabled: true, issuer: 'https://sso.example.com', clientId: 'c', scopes: 'openid email',
    })).toMatchObject({ enabled: true, issuer: 'https://sso.example.com' });

    expect(() => normalizeSsoSettings({ enabled: false, issuer: 'http://insecure', clientId: '', scopes: 'openid' }))
      .toThrowError(/https/);
    expect(() => normalizeSsoSettings({ enabled: true, issuer: 'https://sso.example.com', clientId: '', scopes: 'openid' }))
      .toThrowError(/émetteur et l’identifiant/);
    expect(() => normalizeSsoSettings({ enabled: true, issuer: 'https://sso.example.com', clientId: 'c', scopes: 'email profile' }))
      .toThrowError(/openid/);
    // Constat S7 : aucun émetteur interne, local ou privé.
    for (const issuer of ['https://x', 'https://127.0.0.1', 'https://169.254.169.254', 'https://intranet.local']) {
      expect(() => normalizeSsoSettings({ enabled: false, issuer, clientId: '', scopes: 'openid' })).toThrowError(/adresse https publique/);
    }
  });

  it('normalise les barres obliques finales de l’émetteur', () => {
    expect(normalizeSsoSettings({
      enabled: false, issuer: 'https://sso.example.com//', clientId: 'c', scopes: 'openid',
    }).issuer).toBe('https://sso.example.com');
  });
});

describe('résolution de la configuration effective', () => {
  it('le réglage en base prime sur l’environnement', async () => {
    process.env.OIDC_ISSUER_URL = 'https://env.example.com';
    process.env.OIDC_CLIENT_ID = 'env-client';
    process.env.OIDC_CLIENT_SECRET = 'env-secret';
    const resolved = await resolveOidcConfiguration(async () => ({
      enabled: true,
      issuer: 'https://base.example.com/',
      clientId: 'base-client',
      clientSecret: 'base-secret',
      scopes: 'openid email',
    }));
    expect(resolved).toMatchObject({
      issuer: 'https://base.example.com',
      clientId: 'base-client',
      redirectUrl: expect.stringContaining('/api/auth/oidc/callback'),
    });
    expect(oidcConfigurationFromEnv()?.clientId).toBe('env-client');
    Object.assign(process.env, baseEnv);
  });

  it('retombe sur l’environnement quand la base est absente ou désactivée', async () => {
    process.env.OIDC_ISSUER_URL = 'https://env.example.com';
    process.env.OIDC_CLIENT_ID = 'env-client';
    process.env.OIDC_CLIENT_SECRET = 'env-secret';
    expect((await resolveOidcConfiguration(async () => null))?.issuer)
      .toBe('https://env.example.com');
    expect((await resolveOidcConfiguration(async () => ({
      enabled: false, issuer: 'https://base.example.com', clientId: 'x', clientSecret: 'y', scopes: 'openid',
    })))?.issuer).toBe('https://env.example.com');
    delete process.env.OIDC_ISSUER_URL;
    delete process.env.OIDC_CLIENT_ID;
    delete process.env.OIDC_CLIENT_SECRET;
    expect(await resolveOidcConfiguration(async () => null)).toBeNull();
    Object.assign(process.env, baseEnv);
  });
});

describe('service des réglages SSO', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.audit.mockResolvedValue(undefined);
  });

  it('réserve l’écriture à l’administration et ne journalise jamais le secret', async () => {
    mocks.checkPermission.mockResolvedValue(true);
    // Premier appel : état courant. Relecture : état réécrit par le service.
    mocks.organizationFindUnique
      .mockResolvedValueOnce({
        id: 'org-a',
        settings: { sso: { enabled: false, issuer: '', clientId: '', clientSecret: 'ancien', scopes: 'openid' } },
      })
      .mockResolvedValue({
        id: 'org-a',
        settings: { sso: { enabled: true, issuer: 'https://sso.example.com', clientId: 'client-1', clientSecret: 'nouveau-secret', scopes: 'openid email profile' } },
      });
    mocks.organizationUpdate.mockResolvedValue({});
    const view = await setSsoSettings(actor, {
      enabled: true,
      issuer: 'https://sso.example.com',
      clientId: 'client-1',
      clientSecret: 'nouveau-secret',
      scopes: 'openid email profile',
    });
    expect(view.complete).toBe(true);
    expect(view.secretConfigured).toBe(true);
    expect(mocks.organizationUpdate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        settings: expect.objectContaining({
          sso: expect.objectContaining({ clientSecret: 'nouveau-secret' }),
        }),
      }),
    }));
    // L'audit est écrit dans la transaction de l'écriture.
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'sso.update',
      data: expect.not.objectContaining({ clientSecret: expect.anything() }),
    }), expect.anything());
  });

  it('conserve le secret existant quand le champ est laissé vide', async () => {
    mocks.checkPermission.mockResolvedValue(true);
    mocks.organizationFindUnique.mockResolvedValue({
      id: 'org-a',
      settings: { sso: { enabled: true, issuer: 'https://sso.example.com', clientId: 'client-1', clientSecret: 'gardé', scopes: 'openid' } },
    });
    mocks.organizationUpdate.mockResolvedValue({});
    const view = await setSsoSettings(actor, {
      enabled: true, issuer: 'https://sso.example.com', clientId: 'client-1', scopes: 'openid email',
    });
    expect(view.secretConfigured).toBe(true);
    expect(mocks.organizationUpdate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        settings: expect.objectContaining({
          sso: expect.objectContaining({ clientSecret: 'gardé' }),
        }),
      }),
    }));
  });

  it('refuse l’activation sans secret connu', async () => {
    mocks.checkPermission.mockResolvedValue(true);
    mocks.organizationFindUnique.mockResolvedValue({ id: 'org-a', settings: {} });
    await expect(setSsoSettings(actor, {
      enabled: true, issuer: 'https://sso.example.com', clientId: 'c', scopes: 'openid',
    })).rejects.toMatchObject({ code: 'incomplete_sso' });
    expect(mocks.organizationUpdate).not.toHaveBeenCalled();
  });

  it('refuse sans la permission user.manage', async () => {
    mocks.checkPermission.mockResolvedValue(false);
    await expect(setSsoSettings(actor, {
      enabled: false, issuer: '', clientId: '', scopes: 'openid',
    })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
  });

  it('la vue expose l’URL de retour et l’état sans jamais le secret', async () => {
    mocks.organizationFindUnique.mockResolvedValue({
      settings: { sso: { enabled: true, issuer: 'https://sso.example.com', clientId: 'c', clientSecret: 'x', scopes: 'openid' } },
    });
    const view = await getSsoSettingsView('org-a');
    expect(view.complete).toBe(true);
    expect(view.redirectUrl).toContain('/api/auth/oidc/callback');
    expect('clientSecret' in view).toBe(false);
  });
});
