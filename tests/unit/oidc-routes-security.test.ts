import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  after: vi.fn(),
  cookieGet: vi.fn(),
  cookieDelete: vi.fn(),
  resolveConfiguration: vi.fn(),
  bindConfiguration: vi.fn(),
  decodeState: vi.fn(),
  discoverProvider: vi.fn(),
  loadJwks: vi.fn(),
  fingerprint: vi.fn(),
  verifyIdToken: vi.fn(),
  userFindFirst: vi.fn(),
  auditCreate: vi.fn(),
  createSession: vi.fn(),
  clientIp: vi.fn(),
  recordLoginFailure: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: mocks.after,
}));

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    get: mocks.cookieGet,
    delete: mocks.cookieDelete,
  })),
}));

vi.mock('@/server/db', () => ({
  db: {
    user: { findFirst: mocks.userFindFirst },
    auditEvent: { create: mocks.auditCreate },
  },
}));

vi.mock('@/server/auth', () => ({
  clientIp: mocks.clientIp,
  createSession: mocks.createSession,
}));

vi.mock('@/lib/audit', () => ({ recordLoginFailure: mocks.recordLoginFailure }));
vi.mock('@/lib/logger', () => ({
  logger: { warn: mocks.loggerWarn, error: mocks.loggerError },
}));

vi.mock('@/server/oidc', () => ({
  OIDC_STATE_COOKIE: 'tempo_oidc_state',
  OidcTokenError: class OidcTokenError extends Error {
    constructor(public code: string, message: string) {
      super(message);
    }
  },
  resolveOidcConfiguration: mocks.resolveConfiguration,
  bindOidcConfigurationToTenant: mocks.bindConfiguration,
  decodeOidcState: mocks.decodeState,
  discoverProvider: mocks.discoverProvider,
  loadJwks: mocks.loadJwks,
  oidcConfigurationFingerprint: mocks.fingerprint,
  verifyIdToken: mocks.verifyIdToken,
}));

import { GET } from '@/app/api/auth/oidc/callback/route';
import { OidcTokenError } from '@/server/oidc';

const configuration = {
  organizationId: 'org-a',
  issuer: 'https://sso.example.test',
  clientId: 'tempo-client',
  clientSecret: 'secret',
  scopes: 'openid email',
  redirectUrl: 'https://tempo.example.test/api/auth/oidc/callback',
};

describe('retour OIDC multi-tenant', () => {
  beforeEach(() => {
    vi.stubEnv('APP_BASE_URL', 'https://tempo.example.test');
    vi.clearAllMocks();
    mocks.resolveConfiguration.mockResolvedValue(configuration);
    mocks.bindConfiguration.mockImplementation(async (value) => value);
    mocks.cookieGet.mockReturnValue({ value: 'signed-state' });
    mocks.decodeState.mockReturnValue({
      state: 'state-a',
      nonce: 'nonce-a',
      codeVerifier: 'verifier-a',
      organizationId: 'org-a',
      configurationFingerprint: 'fingerprint-a',
      expiresAt: 1_900_000_000,
    });
    mocks.fingerprint.mockReturnValue('fingerprint-a');
    mocks.discoverProvider.mockResolvedValue({
      authorizationEndpoint: 'https://sso.example.test/authorize',
      tokenEndpoint: 'https://sso.example.test/token',
      jwksUri: 'https://sso.example.test/jwks',
    });
    mocks.loadJwks.mockResolvedValue(new Map());
    mocks.verifyIdToken.mockReturnValue({
      sub: 'oidc-subject',
      email: 'alice@example.test',
      emailVerified: true,
      name: 'Alice',
    });
    mocks.userFindFirst.mockResolvedValue({
      id: 'user-a',
      organizationId: 'org-a',
      status: 'ACTIVE',
    });
    mocks.createSession.mockResolvedValue(undefined);
    mocks.clientIp.mockResolvedValue('127.0.0.1');
    mocks.after.mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ id_token: 'signed-id-token' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('cherche le compte uniquement dans le tenant lié à l’état signé', async () => {
    const response = await GET(new Request(
      'https://tempo.example.test/api/auth/oidc/callback?code=code-a&state=state-a',
    ));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://tempo.example.test/accueil');
    expect(mocks.userFindFirst).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-a',
        email: 'alice@example.test',
      },
    });
    expect(mocks.createSession).toHaveBeenCalledWith('user-a');
    expect(mocks.cookieDelete).toHaveBeenCalledWith('tempo_oidc_state');
  });

  it('rejette avant l’échange de jeton si le tenant de l’état ne correspond plus', async () => {
    mocks.decodeState.mockReturnValue({
      state: 'state-a',
      nonce: 'nonce-a',
      codeVerifier: 'verifier-a',
      organizationId: 'org-b',
      configurationFingerprint: 'fingerprint-a',
      expiresAt: 1_900_000_000,
    });

    const response = await GET(new Request(
      'https://tempo.example.test/api/auth/oidc/callback?code=code-a&state=state-a',
    ));

    expect(response.headers.get('location')).toContain('/login?sso=state');
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.userFindFirst).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('rejette avant l’échange si la configuration a changé pendant la connexion', async () => {
    mocks.fingerprint.mockReturnValue('fingerprint-b');

    const response = await GET(new Request(
      'https://tempo.example.test/api/auth/oidc/callback?code=code-a&state=state-a',
    ));

    expect(response.headers.get('location')).toContain('/login?sso=state');
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('refuse une adresse dont le fournisseur ne prouve pas explicitement la vérification', async () => {
    mocks.verifyIdToken.mockReturnValue({
      sub: 'oidc-subject',
      email: 'alice@example.test',
      emailVerified: null,
      name: 'Alice',
    });

    const response = await GET(new Request(
      'https://tempo.example.test/api/auth/oidc/callback?code=code-a&state=state-a',
    ));

    expect(response.headers.get('location')).toContain('/login?sso=email_unverified');
    expect(mocks.userFindFirst).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('réessaie une seule fois la vérification après renouvellement d’une clé inconnue', async () => {
    mocks.verifyIdToken.mockImplementationOnce(() => {
      throw new OidcTokenError('unknown_key', 'Clé inconnue.');
    });
    const response = await GET(new Request(
      'https://tempo.example.test/api/auth/oidc/callback?code=code-a&state=state-a',
    ));
    expect(response.headers.get('location')).toBe('https://tempo.example.test/accueil');
    expect(mocks.loadJwks).toHaveBeenCalledTimes(2);
    expect(mocks.loadJwks).toHaveBeenLastCalledWith('https://sso.example.test/jwks', undefined, { refresh: true });
    expect(mocks.verifyIdToken).toHaveBeenCalledTimes(2);
    expect(mocks.createSession).toHaveBeenCalledOnce();
  });

  it.each(['unknown_key', 'bad_signature', 'bad_nonce', 'bad_audience'])(
    'refuse le jeton toujours invalide (%s) sans renouvellement en boucle', async (code) => {
      mocks.verifyIdToken.mockImplementation(() => { throw new OidcTokenError(code, 'Jeton invalide.'); });
      const response = await GET(new Request(
        'https://tempo.example.test/api/auth/oidc/callback?code=code-a&state=state-a',
      ));
      expect(response.headers.get('location')).toContain(`/login?sso=${code}`);
      expect(mocks.loadJwks).toHaveBeenCalledTimes(code === 'unknown_key' ? 2 : 1);
      expect(mocks.createSession).not.toHaveBeenCalled();
    },
  );
});

// Constat S3 : le retour OIDC anonyme n'écrit plus en base pour une SSO
// inactive ou un code manquant, borne l'erreur du fournisseur et limite le
// débit par adresse IP.
describe('retour OIDC : écritures et débit bornés', () => {
  const callback = (query = '') => GET(new Request(`https://tempo.example.test/api/auth/oidc/callback${query}`));
  beforeEach(() => {
    vi.stubEnv('APP_BASE_URL', 'https://tempo.example.test');
    vi.clearAllMocks();
    mocks.resolveConfiguration.mockResolvedValue(configuration);
    mocks.bindConfiguration.mockImplementation(async (value) => value);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('journalise sans ligne d’audit une SSO inactive ou un code manquant', async () => {
    mocks.clientIp.mockResolvedValue('203.0.113.10');
    mocks.bindConfiguration.mockResolvedValue(null);
    for (let index = 0; index < 5; index++) expect((await callback()).headers.get('location')).toContain('sso=inactive');
    mocks.bindConfiguration.mockImplementation(async (value) => value);
    expect((await callback('?state=seul')).headers.get('location')).toContain('sso=missing_code');
    expect(mocks.after).not.toHaveBeenCalled();
    expect(mocks.recordLoginFailure).not.toHaveBeenCalled();
    expect(mocks.loggerWarn).toHaveBeenCalledWith(expect.objectContaining({ reason: 'sso_inactive' }), 'oidc.callback_rejected');
  });

  it('borne la chaîne d’erreur transmise par le fournisseur', async () => {
    mocks.clientIp.mockResolvedValue('203.0.113.11');
    await callback(`?error=${encodeURIComponent(`access_denied${'x'.repeat(5000)}<script>`)}`);
    expect(mocks.after).toHaveBeenCalledTimes(1);
    await mocks.after.mock.calls[0][0]();
    const data = mocks.recordLoginFailure.mock.calls[0][1] as { providerError: string };
    expect(data.providerError.length).toBeLessThanOrEqual(64);
    expect(data.providerError).toMatch(/^[A-Za-z0-9_.-]+$/);
  });

  it('limite le débit par adresse IP', async () => {
    mocks.clientIp.mockResolvedValue('198.51.100.12');
    mocks.bindConfiguration.mockResolvedValue(null);
    const locations: string[] = [];
    for (let index = 0; index < 40; index++) locations.push((await callback()).headers.get('location') ?? '');
    expect(locations.slice(0, 30).every((location) => location.includes('sso=inactive'))).toBe(true);
    expect(locations.slice(30).every((location) => location.includes('sso=rate_limited'))).toBe(true);
  });
});
