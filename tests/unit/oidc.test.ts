import { createHash, generateKeyPairSync, privateEncrypt, sign as cryptoSign } from 'node:crypto';
import type { JsonWebKey as NodeJsonWebKey } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildAuthorizationUrl,
  decodeOidcState,
  discoverProvider,
  encodeOidcState,
  loadJwks,
  oidcConfigurationFingerprint,
  oidcConfigurationFromEnv,
  pkceChallenge,
  resetOidcCaches,
  verifyIdToken,
} from '@/server/oidc';

function base64Url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

function makeJwks() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as NodeJsonWebKey;
  const jwks = new Map<string, NodeJsonWebKey>([['key-1', jwk]]);
  return { jwks, privateKey };
}

function signIdToken(
  privateKey: ReturnType<typeof makeJwks>['privateKey'],
  payload: Record<string, unknown>,
): string {
  const header = base64Url(JSON.stringify({ alg: 'RS256', kid: 'key-1', typ: 'JWT' }));
  const body = base64Url(JSON.stringify(payload));
  const signature = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${body}`), privateKey);
  return `${header}.${body}.${base64Url(signature)}`;
}

const ISSUER = 'https://sso.example.com';
const AUDIENCE = 'tempo-client';

afterEach(() => {
  resetOidcCaches();
});

function validPayload(now: number, nonce: string): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: 'user-42',
    email: 'Alex.Martin@Example.com',
    email_verified: true,
    name: 'Alex Martin',
    nonce,
    iat: now,
    exp: now + 3600,
  };
}

describe('configuration OIDC', () => {
  it('reste inactive sans les trois variables obligatoires', () => {
    const before = { ...process.env };
    delete process.env.OIDC_ISSUER_URL;
    delete process.env.OIDC_CLIENT_ID;
    delete process.env.OIDC_CLIENT_SECRET;
    expect(oidcConfigurationFromEnv()).toBeNull();
    process.env.OIDC_ISSUER_URL = 'https://sso.example.com/';
    process.env.OIDC_CLIENT_ID = 'client';
    expect(oidcConfigurationFromEnv()).toBeNull();
    process.env.OIDC_CLIENT_SECRET = 'secret';
    const configuration = oidcConfigurationFromEnv();
    expect(configuration).toMatchObject({
      issuer: 'https://sso.example.com',
      redirectUrl: expect.stringContaining('/api/auth/oidc/callback'),
    });
    Object.assign(process.env, before);
  });

  it('inclut le tenant, l’émetteur et le client dans l’empreinte de configuration', () => {
    const base = {
      organizationId: 'org-a',
      issuer: ISSUER,
      clientId: AUDIENCE,
      clientSecret: 'secret',
      scopes: 'openid email',
      redirectUrl: 'https://tempo.example.test/api/auth/oidc/callback',
    };
    const fingerprint = oidcConfigurationFingerprint(base);
    expect(oidcConfigurationFingerprint({ ...base, clientSecret: 'secret-rotated' })).toBe(fingerprint);
    expect(oidcConfigurationFingerprint({ ...base, organizationId: 'org-b' })).not.toBe(fingerprint);
    expect(oidcConfigurationFingerprint({ ...base, issuer: 'https://other.example.test' })).not.toBe(fingerprint);
    expect(oidcConfigurationFingerprint({ ...base, clientId: 'other-client' })).not.toBe(fingerprint);
  });
});

describe('isolation des caches OIDC', () => {
  it('isole la découverte par émetteur tout en réutilisant le cache du même émetteur', async () => {
    const fetcher = vi.fn(async (url: string) => {
      const issuer = url.split('/.well-known/')[0];
      return {
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
      };
    });

    const tenantA = await discoverProvider('https://tenant-a.example.test', fetcher);
    const tenantB = await discoverProvider('https://tenant-b.example.test', fetcher);
    const tenantAFromCache = await discoverProvider('https://tenant-a.example.test/', fetcher);

    expect(tenantA.tokenEndpoint).toBe('https://tenant-a.example.test/token');
    expect(tenantB.tokenEndpoint).toBe('https://tenant-b.example.test/token');
    expect(tenantAFromCache).toBe(tenantA);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  // Constat S7 : aucune adresse interne pour l'émetteur ni pour les points
  // annoncés par le document de découverte.
  it('refuse un émetteur ou un point découvert interne ou non https', async () => {
    const fetcher = vi.fn(async () => ({ authorization_endpoint: 'https://sso.example.com/authorize', token_endpoint: 'https://169.254.169.254/latest', jwks_uri: 'https://sso.example.com/jwks' }));
    for (const issuer of ['https://127.0.0.1', 'https://169.254.169.254', 'https://localhost', 'https://[::1]', 'https://10.0.0.8', 'https://0x7f.1', 'http://sso.example.com']) {
      await expect(discoverProvider(issuer, fetcher)).rejects.toThrow(/adresse https publique/);
    }
    expect(fetcher).not.toHaveBeenCalled();
    await expect(discoverProvider('https://sso.example.com', fetcher)).rejects.toThrow(/adresse https publique/);
  });

  it('isole les clés par URI JWKS tout en réutilisant le cache exact', async () => {
    const fetcher = vi.fn(async (url: string) => ({
      keys: [{ kid: url.includes('tenant-a') ? 'key-a' : 'key-b', kty: 'RSA', n: 'n', e: 'AQAB' }],
    }));

    const tenantA = await loadJwks('https://tenant-a.example.test/jwks', fetcher);
    const tenantB = await loadJwks('https://tenant-b.example.test/jwks', fetcher);
    const tenantAFromCache = await loadJwks('https://tenant-a.example.test/jwks', fetcher);

    expect([...tenantA.keys()]).toEqual(['key-a']);
    expect([...tenantB.keys()]).toEqual(['key-b']);
    expect(tenantAFromCache).toBe(tenantA);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe('vérification du jeton ID', () => {
  const { jwks, privateKey } = makeJwks();
  const now = 1_800_000_000;

  it('accepte un jeton valide et normalise l’email', () => {
    const claims = verifyIdToken({
      idToken: signIdToken(privateKey, validPayload(now, 'nonce-1')),
      issuer: ISSUER,
      audience: AUDIENCE,
      nonce: 'nonce-1',
      jwks,
      now,
    });
    expect(claims).toMatchObject({ sub: 'user-42', email: 'alex.martin@example.com', emailVerified: true });
  });
  it.each([undefined, null, '', 42, 'é', 'a'.repeat(256)])('rejette un sujet invalide (%j)', (sub) => {
    expect(() => verifyIdToken({ idToken: signIdToken(privateKey, { ...validPayload(now, 'n'), sub }),
      issuer: ISSUER, audience: AUDIENCE, nonce: 'n', jwks, now })).toThrowError(/Identifiant/);
  });
  it('accepte un identifiant ASCII de 255 caractères', () => {
    expect(verifyIdToken({ idToken: signIdToken(privateKey, { ...validPayload(now, 'n'), sub: 'a'.repeat(255) }),
      issuer: ISSUER, audience: AUDIENCE, nonce: 'n', jwks, now }).sub).toHaveLength(255);
  });

  it('rejette signature, audience, émetteur, expiration et nonce', () => {
    const token = signIdToken(privateKey, validPayload(now, 'nonce-1'));
    const attempts = [
      { ...validPayload(now, 'autre'), label: 'bad_nonce' },
    ];
    expect(() => verifyIdToken({
      idToken: token, issuer: ISSUER, audience: 'autre-app', nonce: 'nonce-1', jwks, now,
    })).toThrowError(/application/);
    expect(() => verifyIdToken({
      idToken: token, issuer: 'https://evil.example.com', audience: AUDIENCE, nonce: 'nonce-1', jwks, now,
    })).toThrowError(/Émetteur/);
    expect(() => verifyIdToken({
      idToken: token, issuer: ISSUER, audience: AUDIENCE, nonce: 'nonce-1', jwks, now: now + 7200,
    })).toThrowError(/expiré/);
    for (const attempt of attempts) {
      expect(() => verifyIdToken({
        idToken: signIdToken(privateKey, attempt), issuer: ISSUER, audience: AUDIENCE, nonce: 'nonce-1', jwks, now,
      })).toThrowError(/nonce/i);
    }
  });

  // Constat S7 : « aud » peut être un tableau (RFC 7519) ; plusieurs
  // audiences exigent « azp » égal au client.
  it('accepte une audience en tableau, avec azp quand elles sont plusieurs', () => {
    const base = { issuer: ISSUER, audience: AUDIENCE, nonce: 'nonce-1', jwks, now };
    expect(verifyIdToken({ ...base, idToken: signIdToken(privateKey, { ...validPayload(now, 'nonce-1'), aud: [AUDIENCE] }) })).toMatchObject({ sub: 'user-42' });
    expect(verifyIdToken({ ...base, idToken: signIdToken(privateKey, { ...validPayload(now, 'nonce-1'), aud: [AUDIENCE, 'api'], azp: AUDIENCE }) })).toMatchObject({ sub: 'user-42' });
    expect(() => verifyIdToken({ ...base, idToken: signIdToken(privateKey, { ...validPayload(now, 'nonce-1'), aud: [AUDIENCE, 'api'] }) })).toThrowError(/application/);
    expect(() => verifyIdToken({ ...base, idToken: signIdToken(privateKey, { ...validPayload(now, 'nonce-1'), aud: ['autre-app'] }) })).toThrowError(/application/);
  });

  it('tolère le gabarit {tenantid} avec le claim tid (Entra ID)', () => {
    const payload = {
      ...validPayload(now, 'n'),
      iss: 'https://login.microsoftonline.com/tenant-9/v2.0',
      tid: 'tenant-9',
    };
    const claims = verifyIdToken({
      idToken: signIdToken(privateKey, payload),
      issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
      audience: AUDIENCE,
      nonce: 'n',
      jwks,
      now,
    });
    expect(claims.sub).toBe('user-42');
  });

  it('rejette une signature falsifiée et les algorithmes faibles', () => {
    const header = base64Url(JSON.stringify({ alg: 'HS256', kid: 'key-1' }));
    const body = base64Url(JSON.stringify(validPayload(now, 'n')));
    const forgedSignature = base64Url(privateEncrypt({ key: privateKey, padding: 1 }, Buffer.from('x')));
    expect(() => verifyIdToken({
      idToken: `${header}.${body}.${forgedSignature}`,
      issuer: ISSUER, audience: AUDIENCE, nonce: 'n', jwks, now,
    })).toThrowError(/Algorithme/);

    const [h, p] = signIdToken(privateKey, validPayload(now, 'n')).split('.');
    expect(() => verifyIdToken({
      idToken: `${h}.${p}.${base64Url(Buffer.from('falsifié'))}`,
      issuer: ISSUER, audience: AUDIENCE, nonce: 'n', jwks, now,
    })).toThrowError(/signature/i);
  });
});

describe('signature ES256 au format JWS', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwks = new Map([['ec-key', publicKey.export({ format: 'jwk' })]]);
  const now = 1_800_000_000;
  const claims = { issuer: ISSUER, audience: AUDIENCE, nonce: 'ec-nonce', jwks, now };
  const header = base64Url(JSON.stringify({ alg: 'ES256', kid: 'ec-key' }));
  const body = base64Url(JSON.stringify(validPayload(now, 'ec-nonce')));
  function token(dsaEncoding: 'ieee-p1363' | 'der') {
    const signature = cryptoSign('sha256', Buffer.from(`${header}.${body}`), { key: privateKey, dsaEncoding });
    return `${header}.${body}.${base64Url(signature)}`;
  }

  it('accepte la signature brute R/S de 64 octets produite par un fournisseur ES256', () => {
    expect(verifyIdToken({ ...claims, idToken: token('ieee-p1363') })).toMatchObject({ sub: 'user-42' });
  });

  it('refuse une signature DER, qui n’est pas une signature JWS ES256', () => {
    expect(() => verifyIdToken({ ...claims, idToken: token('der') })).toThrowError(/signature/i);
  });

  it('refuse une signature ES256 altérée', () => {
    const parts = token('ieee-p1363').split('.');
    const signature = Buffer.from(parts[2], 'base64url');
    signature[0] ^= 1;
    expect(() => verifyIdToken({ ...claims, idToken: `${parts[0]}.${parts[1]}.${base64Url(signature)}` })).toThrowError(/signature/i);
  });

  it('refuse une clé RSA utilisée pour un en-tête ES256 même avec une signature RSA valide', () => {
    const rsa = makeJwks();
    const rsaHeader = base64Url(JSON.stringify({ alg: 'ES256', kid: 'key-1' }));
    const signature = cryptoSign('RSA-SHA256', Buffer.from(`${rsaHeader}.${body}`), rsa.privateKey);
    expect(() => verifyIdToken({ ...claims, jwks: rsa.jwks, idToken: `${rsaHeader}.${body}.${base64Url(signature)}` })).toThrowError(/clé|algorithme/i);
  });
});

describe('renouvellement borné des JWKS après rotation', () => {
  it('remplace les clés en cache sans attendre le TTL et borne les rafraîchissements inconnus', async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn()
        .mockResolvedValueOnce({ keys: [{ kid: 'old', kty: 'RSA' }] })
        .mockResolvedValue({ keys: [{ kid: 'new', kty: 'RSA' }] });
      const uri = 'https://rotation.example.test/jwks';
      expect((await loadJwks(uri, fetcher)).has('old')).toBe(true);
      expect((await loadJwks(uri, fetcher, { refresh: true })).has('new')).toBe(true);
      await loadJwks(uri, fetcher, { refresh: true });
      expect(fetcher).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(60_001);
      await loadJwks(uri, fetcher, { refresh: true });
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('partage un renouvellement entre plusieurs retours SSO simultanés', async () => {
    const uri = 'https://concurrent.example.test/jwks';
    let finish!: (value: unknown) => void;
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ keys: [{ kid: 'old', kty: 'RSA' }] })
      .mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await loadJwks(uri, fetcher);
    const first = loadJwks(uri, fetcher, { refresh: true });
    const second = loadJwks(uri, fetcher, { refresh: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
    finish({ keys: [{ kid: 'new', kty: 'RSA' }] });
    expect((await first).has('new')).toBe(true);
    expect((await second).has('new')).toBe(true);
  });

  it('conserve les clés précédentes et évite de marteler le fournisseur après un échec', async () => {
    const uri = 'https://unavailable.example.test/jwks';
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ keys: [{ kid: 'old', kty: 'RSA' }] })
      .mockRejectedValue(new Error('Fournisseur indisponible'));
    await loadJwks(uri, fetcher);
    await expect(loadJwks(uri, fetcher, { refresh: true })).rejects.toThrow('indisponible');
    expect((await loadJwks(uri, fetcher, { refresh: true })).has('old')).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('laisse une connexion avec clé connue utiliser le cache pendant un renouvellement lent', async () => {
    const uri = 'https://slow-refresh.example.test/jwks';
    let finish!: (value: unknown) => void;
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ keys: [{ kid: 'old', kty: 'RSA' }] })
      .mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await loadJwks(uri, fetcher);
    const refreshing = loadJwks(uri, fetcher, { refresh: true });
    let knownKeyReady = false;
    const knownKey = loadJwks(uri, fetcher).then((keys) => { knownKeyReady = keys.has('old'); });
    await Promise.resolve();
    try {
      expect(knownKeyReady).toBe(true);
    } finally {
      finish({ keys: [{ kid: 'new', kty: 'RSA' }] });
      await Promise.all([refreshing, knownKey]);
    }
  });
});

describe('état signé et PKCE', () => {
  it('fait l’aller-retour état → cookie → vérification, puis rejette toute altération', () => {
    const secret = 'client-secret';
    const { cookieValue } = encodeOidcState(secret, {
      state: 'etat-abc',
      nonce: 'nonce-xyz',
      codeVerifier: 'verifier-123',
      organizationId: 'org-a',
      configurationFingerprint: 'fingerprint-a',
    });
    const decoded = decodeOidcState(secret, cookieValue, 'etat-abc');
    expect(decoded).toMatchObject({
      state: 'etat-abc', nonce: 'nonce-xyz', codeVerifier: 'verifier-123',
      organizationId: 'org-a', configurationFingerprint: 'fingerprint-a',
    });

    expect(() => decodeOidcState('autre-secret', cookieValue, 'etat-abc')).toThrowError(/altérée/);
    expect(() => decodeOidcState(secret, `${cookieValue.slice(0, -2)}aa`, 'etat-abc')).toThrowError();
    expect(() => decodeOidcState(secret, cookieValue, 'etat-different')).toThrowError(/incohérente/);
    expect(() => decodeOidcState(
      secret,
      encodeOidcState(secret, {
        state: 's', nonce: 'n', codeVerifier: 'v',
        organizationId: 'org-a', configurationFingerprint: 'fingerprint-a',
        expiresAt: Math.floor(Date.now() / 1000) - 10,
      }).cookieValue,
      's',
    )).toThrowError(/expirée/);
  });

  it('dérive le défi PKCE et construit l’URL d’autorisation complète', () => {
    const challenge = pkceChallenge('verifier-123');
    expect(challenge).toBe(createHash('sha256').update('verifier-123').digest('base64url'));
    const url = new URL(buildAuthorizationUrl({
      authorizationEndpoint: 'https://sso.example.com/authorize',
      clientId: 'client',
      redirectUrl: 'https://tempo.example.com/api/auth/oidc/callback',
      scopes: 'openid email profile',
      state: 's1',
      nonce: 'n1',
      codeChallenge: challenge,
    }));
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBe(challenge);
    expect(url.searchParams.get('nonce')).toBe('n1');
    expect(url.searchParams.get('state')).toBe('s1');
  });
});
