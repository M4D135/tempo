import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';
import { secureAuthCookie } from '@/lib/local-http-development';

describe('politique CSP', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['dev', 'http://127.0.0.1:3105', false],
    ['dev', 'http://localhost:3105', false],
    ['dev', 'http://[::1]:3105', false],
    ['dev', 'https://localhost:3105', true],
    ['dev', 'https://tempo.example', true],
    ['dev', 'http://tempo.example', true],
    ['dev', 'http://localhost.example', true],
    ['dev', 'http://synthetic:synthetic@localhost', true],
    ['dev', 'invalid', true],
    ['dev', undefined, true],
    [undefined, 'http://localhost:3105', true],
    ['prod', 'http://localhost:3105', true],
    ['staging', 'http://localhost:3105', true],
  ] as const)('transport CSP pour %s / %s', (environment, baseUrl, upgrade) => {
    vi.stubEnv('TEMPO_ENV', environment);
    vi.stubEnv('APP_BASE_URL', baseUrl);
    vi.stubEnv('NODE_ENV', 'production');
    const policy = proxy(new NextRequest('http://localhost:3105/', {
      headers: { host: 'localhost', 'x-forwarded-host': 'localhost', 'x-forwarded-proto': 'http' },
    })).headers.get('Content-Security-Policy')!;
    expect(policy.includes('upgrade-insecure-requests')).toBe(upgrade);
    expect(secureAuthCookie()).toBe(upgrade);
    expect(policy).not.toContain('unsafe-eval');
    expect(policy).toContain("frame-ancestors 'none'");
  });

  it('réserve unsafe-eval au serveur Next de développement', () => {
    vi.stubEnv('NODE_ENV', 'development');
    expect(proxy(new NextRequest('http://localhost/')).headers.get('Content-Security-Policy')).toContain('unsafe-eval');
  });
  it('autorise les attributs style React sans ouvrir les scripts ni les balises style', () => {
    const response = proxy(new NextRequest('https://tempo.example/calendrier'));
    const policy = response.headers.get('Content-Security-Policy');

    expect(policy).toContain("style-src 'self' 'nonce-");
    expect(policy).toContain("style-src-attr 'unsafe-inline'");
    expect(policy).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
    expect(policy).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(policy).not.toMatch(/style-src(?!-attr)[^;]*'unsafe-inline'/);
  });

  it('génère un nonce différent à chaque requête', () => {
    const first = proxy(new NextRequest('https://tempo.example/')).headers
      .get('Content-Security-Policy');
    const second = proxy(new NextRequest('https://tempo.example/')).headers
      .get('Content-Security-Policy');

    expect(first).not.toBe(second);
  });
});
