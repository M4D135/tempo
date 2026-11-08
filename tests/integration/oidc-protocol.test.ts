import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { sealSsoSecret } from '@/server/sso-secret';
import { OIDC_STATE_COOKIE, resetOidcCaches } from '@/server/oidc';
import { SESSION_COOKIE } from '@/server/auth';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { oidcTestProvider } from '../helpers/oidc-provider';

type Jar = Map<string, { value: string; options?: Record<string, unknown> }>;
type RouteContext = { jar: Jar; headers: Headers; after: (() => unknown)[] };
const host = vi.hoisted(() => ({ context: (() => { throw new Error('Contexte Next absent'); }) as () => RouteContext }));
vi.mock('next/headers', () => ({
  headers: async () => host.context().headers,
  cookies: async () => ({ get: (name: string) => host.context().jar.get(name),
    set: (name: string, value: string, options: Record<string, unknown>) => host.context().jar.set(name, { value, options }),
    delete: (name: string) => host.context().jar.delete(name) }),
}));
vi.mock('next/server', async (original) => ({ ...(await original<typeof import('next/server')>()), after: (task: () => unknown) => host.context().after.push(task) }));
import { GET as startOidc } from '@/app/api/auth/oidc/start/route';
import { GET as finishOidc } from '@/app/api/auth/oidc/callback/route';
const contexts = new AsyncLocalStorage<RouteContext>();
host.context = () => { const value = contexts.getStore(); if (!value) throw new Error('Contexte Next absent'); return value; };

describe.skipIf(!process.env.DATABASE_URL)('OIDC complet : routes, fournisseur HTTP, PKCE, signatures et sessions PostgreSQL', () => {
  let provider: Awaited<ReturnType<typeof oidcTestProvider>>;
  let organizationId: string, user: User, ip: string;
  const otherOrganizations: string[] = [];
  beforeEach(async () => {
    resetOidcCaches(); __resetRateLimitForTests();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('APP_BASE_URL', 'https://tempo.example.test');
    vi.stubEnv('SSO_SECRET_KEY', randomBytes(32).toString('base64'));
    vi.stubEnv('OIDC_ISSUER_URL', ''); vi.stubEnv('OIDC_CLIENT_ID', ''); vi.stubEnv('OIDC_CLIENT_SECRET', '');
    const run = randomUUID(); ip = `2001:db8:${randomBytes(2).toString('hex')}::1`;
    provider = await oidcTestProvider(`oidc-${run}@test.local`);
    organizationId = (await db.organization.create({ data: { name: 'OIDC synthétique', slug: `oidc-${run}`, settings: { sso: {
      enabled: true, issuer: provider.issuer, clientId: provider.clientId, clientSecret: sealSsoSecret(provider.clientSecret), scopes: 'openid email profile',
    } } } })).id;
    user = await db.user.create({ data: { organizationId, email: `oidc-${run}@test.local`, firstName: 'OIDC', lastName: 'Test' } });
    vi.stubGlobal('fetch', provider.fetcher);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await provider?.close();
    const ids = [organizationId, ...otherOrganizations.splice(0)];
    await db.auditEvent.deleteMany({ where: { OR: [{ organizationId: { in: ids } }, { organizationId: null, action: 'auth.login_failed', data: { path: ['ip'], equals: ip } }] } });
    await db.user.deleteMany({ where: { organizationId: { in: ids } } });
    await db.organization.deleteMany({ where: { id: { in: ids } } });
    resetOidcCaches(); __resetRateLimitForTests(); vi.unstubAllEnvs();
  });
  async function route(handler: typeof startOidc, url: string, jar: Jar = new Map()) {
    const context: RouteContext = { jar, headers: new Headers({ 'x-forwarded-for': ip, 'user-agent': 'Tempo protocol fixture' }), after: [] };
    return contexts.run(context, async () => {
      const response = await handler(new Request(url, { headers: context.headers }));
      for (const task of context.after) await task();
      return { response, jar };
    });
  }
  async function begin() {
    const start = await route(startOidc, 'https://tempo.example.test/api/auth/oidc/start');
    expect(start.response.status).toBe(307);
    const authorization = start.response.headers.get('location')!;
    expect(new URL(authorization).origin).toBe(provider.issuer);
    expect(start.jar.get(OIDC_STATE_COOKIE)?.options).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax' });
    const accepted = await provider.fetcher(authorization);
    expect(accepted.status).toBe(302);
    return { callback: accepted.headers.get('location')!, jar: start.jar };
  }
  const sessions = () => db.session.findMany({ where: { userId: user.id } });
  const outcome = (response: Response) => new URL(response.headers.get('location')!).searchParams.get('sso');

  it('vérifie découverte, PKCE S256, code consommé, RS256/JWKS puis crée une vraie session opaque', async () => {
    const flow = await begin();
    const result = await route(finishOidc, flow.callback, flow.jar);
    expect(result.response.headers.get('location')).toBe('https://tempo.example.test/accueil');
    expect(result.jar.has(OIDC_STATE_COOKIE)).toBe(false);
    const cookie = result.jar.get(SESSION_COOKIE)!;
    expect(cookie.options).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax' });
    const stored = await sessions();
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe(createHash('sha256').update(cookie.value).digest('hex'));
    expect(stored[0].id).not.toBe(cookie.value);
    expect(provider.state.counters).toEqual({ discovery: 1, authorize: 1, token: 1, jwks: 1, consumed: 1, pkceRejected: 0 });
    expect(await db.auditEvent.count({ where: { organizationId, actorId: user.id, action: 'auth.login_oidc' } })).toBe(1);
  });
  it('le fournisseur refuse réellement un code sans son vérificateur PKCE', async () => {
    const flow = await begin();
    const response = await provider.fetcher(`${provider.issuer}/token`, { method: 'POST', headers: { authorization: `Basic ${Buffer.from(`${provider.clientId}:${provider.clientSecret}`).toString('base64')}` },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: new URL(flow.callback).searchParams.get('code')!, redirect_uri: provider.redirectUrl, code_verifier: 'wrong' }) });
    expect(response.status).toBe(400);
    expect(provider.state.counters.pkceRejected).toBe(1);
    expect(await sessions()).toHaveLength(0);
  });
  it.each([
    ['bad_nonce', { nonce: 'other' }], ['bad_issuer', { iss: 'https://other.example.test' }], ['bad_audience', { aud: 'other' }],
    ['email_unverified', { email_verified: false }], ['email_unverified', { email_verified: null }],
    ['expired', { exp: 1 }], ['not_yet_valid', { iat: 4_000_000_000 }],
    ['bad_subject', { sub: null }], ['bad_subject', { sub: '' }], ['bad_subject', { sub: 123 }],
    ['bad_subject', { sub: 's'.repeat(256) }], ['bad_subject', { sub: 'é' }],
  ] as const)('refuse %s sans session', async (code, claims) => {
    provider.state.claims = claims;
    const flow = await begin();
    const result = await route(finishOidc, flow.callback, flow.jar);
    expect(outcome(result.response)).toBe(code);
    expect(await sessions()).toHaveLength(0);
    expect(result.jar.has(SESSION_COOKIE)).toBe(false);
  });
  it('refuse une signature produite avec une autre clé', async () => {
    provider.state.badSignature = true;
    const flow = await begin();
    expect(outcome((await route(finishOidc, flow.callback, flow.jar)).response)).toBe('bad_signature');
    expect(await sessions()).toHaveLength(0);
  });
  it('refuse l’état modifié avant d’appeler le point de jetons', async () => {
    const flow = await begin(), callback = new URL(flow.callback); callback.searchParams.set('state', 'wrong');
    expect(outcome((await route(finishOidc, callback.href, flow.jar)).response)).toBe('state');
    expect(provider.state.counters.token).toBe(0); expect(await sessions()).toHaveLength(0);
  });
  it('une configuration changée pendant le parcours invalide l’état signé', async () => {
    const flow = await begin();
    await db.organization.update({ where: { id: organizationId }, data: { settings: { sso: { enabled: true, issuer: provider.issuer,
      clientId: 'changed', clientSecret: sealSsoSecret(provider.clientSecret), scopes: 'openid email' } } } });
    expect(outcome((await route(finishOidc, flow.callback, flow.jar)).response)).toBe('state');
    expect(provider.state.counters.token).toBe(0); expect(await sessions()).toHaveLength(0);
  });
  it('refuse un utilisateur désactivé', async () => {
    await db.user.update({ where: { id: user.id }, data: { status: 'DISABLED' } });
    const flow = await begin();
    expect(outcome((await route(finishOidc, flow.callback, flow.jar)).response)).toBe('unknown_account');
    expect(await sessions()).toHaveLength(0);
  });
  it('refuse un utilisateur supprimé même si son statut est resté actif', async () => {
    await db.user.update({ where: { id: user.id }, data: { deletedAt: new Date() } });
    const flow = await begin();
    expect(outcome((await route(finishOidc, flow.callback, flow.jar)).response)).toBe('unknown_account');
    expect(await sessions()).toHaveLength(0);
  });
  it('ne relie pas le courriel vérifié à un utilisateur d’un autre tenant', async () => {
    const other = await db.organization.create({ data: { name: 'Autre tenant OIDC', slug: randomUUID() } }); otherOrganizations.push(other.id);
    const foreign = await db.user.create({ data: { organizationId: other.id, email: `${randomUUID()}@test.local`, firstName: 'Autre', lastName: 'Test' } });
    provider.state.claims = { email: foreign.email };
    const flow = await begin();
    expect(outcome((await route(finishOidc, flow.callback, flow.jar)).response)).toBe('unknown_account');
    expect(await sessions()).toHaveLength(0);
    expect(await db.session.count({ where: { userId: foreign.id } })).toBe(0);
  });
  it('un code rejoué, même avec une copie du cookie signé, ne crée qu’une session', async () => {
    const flow = await begin(), saved = new Map(flow.jar);
    const results = await Promise.all([route(finishOidc, flow.callback, flow.jar), route(finishOidc, flow.callback, new Map(saved))]);
    expect(results.map((row) => row.response.headers.get('location')).sort()).toEqual(['https://tempo.example.test/accueil', 'https://tempo.example.test/login?sso=exchange']);
    expect(outcome((await route(finishOidc, flow.callback, new Map(saved))).response)).toBe('exchange');
    expect(await sessions()).toHaveLength(1);
    expect(provider.state.counters.consumed).toBe(1);
  });
  it('renouvelle JWKS après une rotation et refuse un ID token d’une autre connexion', async () => {
    const first = await begin();
    await route(finishOidc, first.callback, first.jar);
    provider.state.keyIndex = 1;
    const second = await begin();
    expect((await route(finishOidc, second.callback, second.jar)).response.headers.get('location')).toBe('https://tempo.example.test/accueil');
    expect(provider.state.counters.jwks).toBe(2);
    provider.state.reuseIdToken = provider.state.lastIdToken;
    const replay = await begin();
    expect(outcome((await route(finishOidc, replay.callback, replay.jar)).response)).toBe('bad_nonce');
    expect(await sessions()).toHaveLength(2);
  });
});
