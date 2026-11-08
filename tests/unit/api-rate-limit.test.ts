// Constat S4 : limiteur de débit API non contournable par cookie inventé,
// chemin variable ou clé géante ; budget par utilisateur une fois connecté.
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getSessionUser: vi.fn() }));
vi.mock('@/server/auth', () => ({
  SESSION_COOKIE: 'tempo_session',
  getSessionUser: mocks.getSessionUser,
  AuthError: class AuthError extends Error { constructor(public status: number, message: string) { super(message); } },
}));

import { handleApi, publicRouteLimited, rateLimitKey, rateLimitRoute, userRouteLimited } from '@/server/api';
import { __resetRateLimitForTests } from '@/lib/rate-limit';

const handler = handleApi(async () => new Response('ok'));
const call = (path: string, headers: Record<string, string> = {}) => handler(new Request(`https://tempo.test${path}`, { headers }), { params: Promise.resolve({}) });

describe('limiteur de débit API', () => {
  beforeEach(() => { __resetRateLimitForTests(); vi.clearAllMocks(); mocks.getSessionUser.mockResolvedValue(null); });

  it('compte les cookies inventés sur l’IP : 429 à la 301e, sans lecture de session au-delà', async () => {
    const statuses: number[] = [];
    for (let index = 0; index < 305; index++) statuses.push((await call('/api/v1/me', { 'x-forwarded-for': '203.0.113.1', cookie: `tempo_session=${randomUUID()}` })).status);
    expect(statuses.slice(0, 300).every((status) => status === 200)).toBe(true);
    expect(statuses.slice(300).every((status) => status === 429)).toBe(true);
    expect(mocks.getSessionUser).toHaveBeenCalledTimes(300);
  });

  it('un identifiant variable ou encodé dans le chemin ne crée pas de budget neuf', async () => {
    const statuses: number[] = [];
    for (let index = 0; index < 301; index++) statuses.push((await call(`/api/v1/requests/${index % 2 ? randomUUID() : `%63m${index}`}/decision`, { 'x-forwarded-for': '203.0.113.2' })).status);
    expect(statuses.at(-1)).toBe(429);
    expect(rateLimitRoute('/api/v1/requests/cmabc123xyz0000000000000/decision')).toBe('/api/v1/requests/:id/decision');
    expect(rateLimitRoute('/api/v1/%2e%2e/me')).toBe('/api/v1/:id/me');
  });

  it('donne un budget propre à chaque utilisateur connecté', async () => {
    mocks.getSessionUser.mockResolvedValue({ id: 'user-a' });
    for (let index = 0; index < 300; index++) await call('/api/v1/me', { 'x-forwarded-for': '203.0.113.3', cookie: 'tempo_session=a' });
    expect((await call('/api/v1/me', { 'x-forwarded-for': '203.0.113.3', cookie: 'tempo_session=a' })).status).toBe(429);
    mocks.getSessionUser.mockResolvedValue({ id: 'user-b' });
    expect((await call('/api/v1/me', { 'x-forwarded-for': '203.0.113.3', cookie: 'tempo_session=b' })).status).toBe(200);
  });

  it('borne la taille des clés et limite les routes publiques par IP', () => {
    expect(rateLimitKey('api-ip', 'x'.repeat(8000), '/api/v1/me').length).toBeLessThan(50);
    const request = new Request('https://tempo.test/api/v1/decisions/one-click', { headers: { 'x-forwarded-for': '203.0.113.4' } });
    const limited = Array.from({ length: 31 }, () => publicRouteLimited(request, 'one-click', 30));
    expect(limited.slice(0, 30).every((value) => !value)).toBe(true);
    expect(limited[30]).toBe(true);
  });

  it('donne à une route coûteuse un budget dédié par compte, avec un refus qui dit quand réessayer', async () => {
    const request = new Request('https://tempo.test/api/v1/me/export?userId=autre');
    const detail = 'Réessayez dans quelques minutes.';
    for (let index = 0; index < 5; index++) expect(userRouteLimited(request, 'personal-export', 'user-a', 5, 60_000, detail)).toBeNull();
    const refused = userRouteLimited(request, 'personal-export', 'user-a', 5, 60_000, detail);
    expect(refused?.status).toBe(429);
    expect(Number(refused?.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await refused?.json())).toMatchObject({ code: 'rate_limited', detail });
    // Un autre compte garde son budget ; la chaîne de requête n'en crée pas de nouveau.
    expect(userRouteLimited(request, 'personal-export', 'user-b', 5, 60_000, detail)).toBeNull();
    expect(userRouteLimited(new Request('https://tempo.test/api/v1/me/export?x=1'), 'personal-export', 'user-a', 5, 60_000, detail)?.status).toBe(429);
  });
});
