import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ organizationFindMany: vi.fn() }));

vi.mock('@/server/db', () => ({
  db: { organization: { findMany: mocks.organizationFindMany } },
}));

import {
  bindOidcConfigurationToTenant,
  resolveOidcConfiguration,
  type OidcConfiguration,
} from '@/server/oidc';

const environmentConfiguration: OidcConfiguration = {
  organizationId: null,
  issuer: 'https://sso.example.test',
  clientId: 'tempo-client',
  clientSecret: 'secret',
  scopes: 'openid email',
  redirectUrl: 'https://tempo.example.test/api/auth/oidc/callback',
};

const oidcEnvironment = {
  issuer: process.env.OIDC_ISSUER_URL,
  clientId: process.env.OIDC_CLIENT_ID,
  clientSecret: process.env.OIDC_CLIENT_SECRET,
};

afterEach(() => {
  if (oidcEnvironment.issuer === undefined) delete process.env.OIDC_ISSUER_URL;
  else process.env.OIDC_ISSUER_URL = oidcEnvironment.issuer;
  if (oidcEnvironment.clientId === undefined) delete process.env.OIDC_CLIENT_ID;
  else process.env.OIDC_CLIENT_ID = oidcEnvironment.clientId;
  if (oidcEnvironment.clientSecret === undefined) delete process.env.OIDC_CLIENT_SECRET;
  else process.env.OIDC_CLIENT_SECRET = oidcEnvironment.clientSecret;
});

describe('liaison d’une configuration OIDC à son tenant', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('conserve un fournisseur déjà borné sans consulter un autre tenant', async () => {
    const bound = { ...environmentConfiguration, organizationId: 'org-a' };

    await expect(bindOidcConfigurationToTenant(bound)).resolves.toEqual(bound);
    expect(mocks.organizationFindMany).not.toHaveBeenCalled();
  });

  it('borne le fallback d’environnement seulement lorsqu’il existe exactement une organisation', async () => {
    mocks.organizationFindMany.mockResolvedValue([{ id: 'org-a' }]);

    await expect(bindOidcConfigurationToTenant(environmentConfiguration)).resolves.toEqual({
      ...environmentConfiguration,
      organizationId: 'org-a',
    });
    expect(mocks.organizationFindMany).toHaveBeenCalledWith({
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: 2,
    });
  });

  it.each([
    ['aucune organisation', []],
    ['plusieurs organisations', [{ id: 'org-a' }, { id: 'org-b' }]],
  ])('désactive le fallback sur une instance avec %s', async (_label, organizations) => {
    mocks.organizationFindMany.mockResolvedValue(organizations);

    await expect(bindOidcConfigurationToTenant(environmentConfiguration)).resolves.toBeNull();
  });
});

describe('sélection du fournisseur OIDC administré', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.OIDC_ISSUER_URL;
    delete process.env.OIDC_CLIENT_ID;
    delete process.env.OIDC_CLIENT_SECRET;
  });

  it('résout l’unique fournisseur actif avec son organisation', async () => {
    mocks.organizationFindMany.mockResolvedValue([
      {
        id: 'org-a',
        settings: {
          sso: {
            enabled: true,
            issuer: 'https://sso-a.example.test/',
            clientId: 'client-a',
            clientSecret: 'secret-a',
            scopes: 'openid email',
          },
        },
      },
      { id: 'org-b', settings: {} },
    ]);

    await expect(resolveOidcConfiguration()).resolves.toMatchObject({
      organizationId: 'org-a',
      issuer: 'https://sso-a.example.test',
      clientId: 'client-a',
    });
  });

  it('reste désactivé si plusieurs tenants ont un fournisseur actif sans sélecteur explicite', async () => {
    mocks.organizationFindMany.mockResolvedValue([
      {
        id: 'org-a',
        settings: {
          sso: {
            enabled: true,
            issuer: 'https://sso-a.example.test',
            clientId: 'client-a',
            clientSecret: 'secret-a',
          },
        },
      },
      {
        id: 'org-b',
        settings: {
          sso: {
            enabled: true,
            issuer: 'https://sso-b.example.test',
            clientId: 'client-b',
            clientSecret: 'secret-b',
          },
        },
      },
    ]);

    await expect(resolveOidcConfiguration()).resolves.toBeNull();
  });
});
