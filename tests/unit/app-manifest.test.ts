// Lot 18 (rapport F, « Faits demandés » : Mobile/PWA) : Tempo s'installe sur
// l'écran d'accueil d'un téléphone. Le manifeste et les icônes sont produits
// dans le dépôt à partir du logo et des jetons du thème, sans ressource
// externe, et restent servis sans session (le filtre de src/proxy.ts ne pose
// que l'en-tête CSP).
import { readFileSync } from 'node:fs';
import { NextRequest } from 'next/server';
import { getRedirectUrl, unstable_getResponseFromNextConfig } from 'next/experimental/testing/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import nextConfig from '../../next.config';
import manifest from '@/app/manifest';
import Icon, { generateImageMetadata } from '@/app/icon';
import AppleIcon, { contentType as appleContentType, size as appleSize } from '@/app/apple-icon';
import { proxy } from '@/proxy';

/** Valeur d'un jeton dans le premier bloc `:root` ou `.dark` de globals.css. */
function themeToken(selector: ':root' | '.dark', token: string) {
  const css = readFileSync('src/app/globals.css', 'utf8');
  const start = css.indexOf(`\n${selector} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  const block = css.slice(start, css.indexOf('\n}', start));
  const value = block.match(new RegExp(`\\n\\s*${token}:\\s*(#[0-9a-fA-F]{6});`))?.[1];
  expect(value).toBeDefined();
  return value!.toLowerCase();
}

/** Largeur et hauteur lues dans l'en-tête IHDR d'un PNG. */
function pngSize(bytes: Uint8Array) {
  expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return `${view.getUint32(16)}x${view.getUint32(20)}`;
}

/** Aucune requête réseau pendant le rendu : seules les données embarquées sont admises. */
function forbidNetwork() {
  const calls: string[] = [];
  const original = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('data:')) return original(input, init);
    calls.push(url);
    return Promise.reject(new Error(`Requête réseau interdite : ${url}`));
  });
  return calls;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('manifeste de l’application installable', () => {
  it('décrit Tempo, son entrée, son affichage et ses couleurs issues des jetons du thème', () => {
    const value = manifest();
    expect(value).toMatchObject({
      name: 'Tempo',
      short_name: 'Tempo',
      start_url: '/accueil',
      scope: '/',
      display: 'standalone',
      lang: 'fr',
    });
    expect(value.description?.length).toBeGreaterThan(20);
    // Le thème sombre est celui que Tempo affiche par défaut (src/app/layout.tsx).
    expect(value.background_color).toBe(themeToken('.dark', '--bg'));
    expect(value.theme_color).toBe(themeToken('.dark', '--bg'));
  });

  it('déclare des icônes PNG locales pour Android, dont une variante adaptative', () => {
    const icons = manifest().icons ?? [];
    expect(icons.map(({ sizes, type, purpose }) => ({ sizes, type, purpose }))).toEqual([
      { sizes: '192x192', type: 'image/png', purpose: 'any' },
      { sizes: '512x512', type: 'image/png', purpose: 'any' },
      { sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ]);
    for (const icon of icons) expect(icon.src).toMatch(/^\/icon\/[a-z0-9-]+$/);
  });
});

describe('icônes générées à partir du logo', () => {
  it('rend chaque icône du manifeste à la taille annoncée, sans requête réseau', async () => {
    const calls = forbidNetwork();
    const declared = generateImageMetadata();
    for (const icon of manifest().icons ?? []) {
      const id = icon.src.split('/').at(-1)!;
      const metadata = declared.find((item) => item.id === id);
      expect(metadata, `métadonnées de l’icône ${id}`).toBeDefined();
      expect(`${metadata!.size.width}x${metadata!.size.height}`).toBe(icon.sizes);
      expect(metadata!.contentType).toBe(icon.type);
      const response = await Icon({ id: Promise.resolve(id) });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(pngSize(new Uint8Array(await response.arrayBuffer()))).toBe(icon.sizes);
    }
    expect(calls).toEqual([]);
  });

  it('rend l’icône d’écran d’accueil iOS en 180 × 180 sans requête réseau', async () => {
    const calls = forbidNetwork();
    expect(appleSize).toEqual({ width: 180, height: 180 });
    expect(appleContentType).toBe('image/png');
    const response = AppleIcon();
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(pngSize(new Uint8Array(await response.arrayBuffer()))).toBe('180x180');
    expect(calls).toEqual([]);
  });

  it('répond 404 pour une variante inconnue', async () => {
    const response = await Icon({ id: Promise.resolve('inconnue') });
    expect(response.status).toBe(404);
  });
});

describe('accès sans session', () => {
  const publicPaths = ['/manifest.webmanifest', '/icon/192', '/icon/512', '/icon/maskable', '/apple-icon'];

  it('laisse passer le manifeste et les icônes dans le filtre de src/proxy.ts', () => {
    for (const path of publicPaths) {
      const response = proxy(new NextRequest(`https://tempo.example${path}`));
      expect(response.status, path).toBe(200);
      expect(response.headers.get('location'), path).toBeNull();
      expect(response.headers.get('x-middleware-next'), path).toBe('1');
    }
  });

  it('ne les redirige pas par la configuration Next', async () => {
    for (const path of publicPaths) {
      const response = await unstable_getResponseFromNextConfig({ url: `https://tempo.example${path}`, nextConfig });
      expect(getRedirectUrl(response), path).toBeNull();
    }
  });
});
