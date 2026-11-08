// Module serveur (fédération OIDC) — ne pas importer depuis un Client Component.
//
// Authentification SSO générique (Entra ID, Google, Keycloak…) : flux « code
// d'autorisation » avec PKCE S256, état et nonce signés par HMAC, jeton ID
// vérifié côté serveur (signature JWKS RS256/ES256, émetteur, audience,
// expiration, nonce). Aucune dépendance externe : node:crypto uniquement.

import {
  createHash, createHmac, createPublicKey, createVerify, randomBytes, timingSafeEqual,
} from 'node:crypto';
import type { JsonWebKey as NodeJsonWebKey } from 'node:crypto';
import { isIP } from 'node:net';
import { openSsoSecret } from './sso-secret';

// Le type DOM JsonWebKey n'a pas la signature d'index attendue par node:crypto.
type Jwk = NodeJsonWebKey;

export interface OidcConfiguration {
  /** Tenant auquel ce fournisseur est strictement rattaché. Null seulement
   * pour l'ancien fallback d'environnement, ensuite borné à l'unique tenant. */
  organizationId: string | null;
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  redirectUrl: string;
}

export function oidcConfigurationFromEnv(): OidcConfiguration | null {
  const issuer = process.env.OIDC_ISSUER_URL?.trim().replace(/\/+$/, '');
  const clientId = process.env.OIDC_CLIENT_ID?.trim();
  const clientSecret = process.env.OIDC_CLIENT_SECRET?.trim();
  if (!issuer || !clientId || !clientSecret) return null;
  const baseUrl = (process.env.APP_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  return {
    organizationId: null,
    issuer,
    clientId,
    clientSecret,
    scopes: process.env.OIDC_SCOPES?.trim() || 'openid email profile',
    redirectUrl: `${baseUrl}/api/auth/oidc/callback`,
  };
}

/**
 * Configuration effective du SSO : le réglage administré en base (menu
 * Administration → Connexion SSO) prime, l'environnement reste la roue de
 * secours du déploiement. Injecteur de lecture pour les tests.
 */
export async function resolveOidcConfiguration(
  readSetting: () => Promise<{
    organizationId?: string;
    enabled: boolean;
    issuer: string;
    clientId: string;
    clientSecret: string;
    scopes: string;
  } | null> = readOidcSettingFromDatabase,
): Promise<OidcConfiguration | null> {
  const setting = await readSetting();
  if (setting?.enabled && setting.issuer && setting.clientId && setting.clientSecret) {
    const baseUrl = (process.env.APP_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    return {
      organizationId: setting.organizationId ?? null,
      issuer: setting.issuer.trim().replace(/\/+$/, ''),
      clientId: setting.clientId.trim(),
      clientSecret: setting.clientSecret.trim(),
      scopes: setting.scopes?.trim() || 'openid email profile',
      redirectUrl: `${baseUrl}/api/auth/oidc/callback`,
    };
  }
  return oidcConfigurationFromEnv();
}

// Lecture du réglage en base, découplée pour rester testable. Le bouton SSO
// générique n'est affiché que lorsqu'un seul fournisseur de tenant est actif :
// plusieurs fournisseurs exigeront un sélecteur d'organisation explicite.
async function readOidcSettingFromDatabase() {
  try {
    const { db } = await import('@/server/db');
    const organizations = await db.organization.findMany({
      orderBy: { createdAt: 'asc' },
      select: { id: true, settings: true },
    });
    const active = organizations.flatMap((organization) => {
      const sso = (organization.settings as Record<string, unknown> | null)?.sso as {
        enabled?: unknown; issuer?: unknown; clientId?: unknown;
        clientSecret?: unknown; scopes?: unknown;
      } | undefined;
      return sso?.enabled === true ? [{ organizationId: organization.id, sso }] : [];
    });
    if (active.length !== 1) return null;
    const { organizationId, sso } = active[0]!;
    return {
      organizationId,
      enabled: sso.enabled === true,
      issuer: typeof sso.issuer === 'string' ? sso.issuer : '',
      clientId: typeof sso.clientId === 'string' ? sso.clientId : '',
      // Constat S7 : secret chiffré au repos ; illisible = SSO inactif.
      clientSecret: typeof sso.clientSecret === 'string' ? openSsoSecret(sso.clientSecret) ?? '' : '',
      scopes: typeof sso.scopes === 'string' ? sso.scopes : 'openid email profile',
    };
  } catch {
    return null;
  }
}

export type TenantOidcConfiguration = OidcConfiguration & { organizationId: string };

/** Le fallback OIDC d'environnement n'est sûr que sur une instance à tenant
 * unique. Toute instance multi-tenant doit utiliser un réglage SSO borné. */
export async function bindOidcConfigurationToTenant(
  configuration: OidcConfiguration | null,
): Promise<TenantOidcConfiguration | null> {
  if (!configuration) return null;
  if (configuration.organizationId) return configuration as TenantOidcConfiguration;
  try {
    const { db } = await import('@/server/db');
    const organizations = await db.organization.findMany({
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: 2,
    });
    if (organizations.length !== 1) return null;
    return { ...configuration, organizationId: organizations[0]!.id };
  } catch {
    return null;
  }
}

export function oidcConfigurationFingerprint(configuration: TenantOidcConfiguration): string {
  return createHash('sha256')
    .update([configuration.organizationId, configuration.issuer, configuration.clientId].join('\u0000'))
    .digest('base64url');
}

// ── Découverte et JWKS (mémoires avec TTL) ─────────────────────────────────

export interface OidcProviderMetadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
}

interface Cached<T> { value: T; expiresAt: number }

const DISCOVERY_TTL_MS = 5 * 60_000;
const JWKS_TTL_MS = 15 * 60_000;
const JWKS_REFRESH_COOLDOWN_MS = 60_000;

const discoveryCache = new Map<string, Cached<OidcProviderMetadata>>();
const jwksCache = new Map<string, Cached<Map<string, Jwk>>>();
const jwksInFlight = new Map<string, Promise<Map<string, Jwk>>>();
const jwksRefreshAfter = new Map<string, number>();

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(10_000),
    cache: 'no-store',
  });
  if (!response.ok) {
    throw new Error(`OIDC ${response.status} sur ${url}`);
  }
  return response.json() as Promise<unknown>;
}

/**
 * Constat S7 : le serveur n'appelle que des adresses https publiques. Une
 * boucle locale, un réseau privé, un lien local (métadonnées cloud) ou un nom
 * interne sont refusés pour l'émetteur comme pour les points découverts.
 * L'analyse WHATWG normalise déjà les écritures numériques (0x7f.1, 2130706433).
 */
function internalHost(host: string): boolean {
  if (host === 'localhost' || /\.(localhost|local|internal|lan|home|corp)$/.test(host)) return true;
  const version = isIP(host);
  if (version === 4) {
    const [a, b] = host.split('.').map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (version === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
    if (mapped) return internalHost(mapped[1]!);
    return host === '::' || host === '::1' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host);
  }
  return !host.includes('.');
}
export function assertExternalOidcUrl(value: string, what: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`${what} OIDC refusé : adresse https publique attendue.`); }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:' || url.username || url.password || internalHost(host)) {
    throw new Error(`${what} OIDC refusé : adresse https publique attendue.`);
  }
  return value;
}

export async function discoverProvider(
  issuer: string,
  fetcher: (url: string, init?: RequestInit) => Promise<unknown> = fetchJson,
): Promise<OidcProviderMetadata> {
  assertExternalOidcUrl(issuer, 'Émetteur');
  const cacheKey = issuer.replace(/\/+$/, '');
  const cached = discoveryCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const document = await fetcher(`${issuer}/.well-known/openid-configuration`) as {
    authorization_endpoint?: unknown;
    token_endpoint?: unknown;
    jwks_uri?: unknown;
  };
  const metadata: OidcProviderMetadata = {
    authorizationEndpoint: String(document.authorization_endpoint ?? ''),
    tokenEndpoint: String(document.token_endpoint ?? ''),
    jwksUri: String(document.jwks_uri ?? ''),
  };
  if (!metadata.authorizationEndpoint || !metadata.tokenEndpoint || !metadata.jwksUri) {
    throw new Error('Document de découverte OIDC incomplet.');
  }
  assertExternalOidcUrl(metadata.authorizationEndpoint, 'Point d’autorisation');
  assertExternalOidcUrl(metadata.tokenEndpoint, 'Point de jeton');
  assertExternalOidcUrl(metadata.jwksUri, 'Point des clés');
  discoveryCache.set(cacheKey, { value: metadata, expiresAt: Date.now() + DISCOVERY_TTL_MS });
  return metadata;
}

export async function loadJwks(
  jwksUri: string,
  fetcher: (url: string, init?: RequestInit) => Promise<unknown> = fetchJson,
  options: { refresh?: boolean } = {},
): Promise<Map<string, Jwk>> {
  const cached = jwksCache.get(jwksUri);
  const now = Date.now();
  // Les connexions avec une clé connue continuent à utiliser le cache valide
  // même si un autre retour SSO renouvelle les clés chez un fournisseur lent.
  if (!options.refresh && cached && cached.expiresAt > now) return cached.value;
  // Une rotation peut être détectée par plusieurs connexions simultanées.
  const pending = jwksInFlight.get(jwksUri);
  if (pending) return pending;
  const mayRefresh = options.refresh && (jwksRefreshAfter.get(jwksUri) ?? 0) <= now;
  if (cached && cached.expiresAt > now && !mayRefresh) return cached.value;
  if (options.refresh) {
    // Borner aussi les échecs réseau : un kid inconnu ne doit pas déclencher
    // un nouvel appel au fournisseur à chaque tentative de connexion.
    jwksRefreshAfter.set(jwksUri, now + JWKS_REFRESH_COOLDOWN_MS);
  }
  const loading = (async () => {
    const document = await fetcher(jwksUri) as { keys?: unknown };
    const keys = new Map<string, Jwk>();
    if (Array.isArray(document.keys)) {
      for (const key of document.keys) {
        const jwk = key as { kid?: unknown; kty?: unknown };
        if (typeof jwk.kid === 'string' && jwk.kty) keys.set(jwk.kid, jwk as Jwk);
      }
    }
    if (keys.size === 0) throw new Error('Aucune clé JWKS exploitable.');
    jwksCache.set(jwksUri, { value: keys, expiresAt: Date.now() + JWKS_TTL_MS });
    return keys;
  })();
  jwksInFlight.set(jwksUri, loading);
  try {
    return await loading;
  } finally {
    jwksInFlight.delete(jwksUri);
  }
}

/** Invalide les caches (tests). */
export function resetOidcCaches(): void {
  discoveryCache.clear();
  jwksCache.clear();
  jwksInFlight.clear();
  jwksRefreshAfter.clear();
}

// ── Vérification du jeton ID ───────────────────────────────────────────────

export interface IdTokenClaims {
  sub: string;
  email: string | null;
  emailVerified: boolean | null;
  name: string | null;
}

function base64UrlDecode(part: string): Buffer {
  return Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function jwkToPemLike(key: Jwk): { algorithm: string; keyData: string } | null {
  try {
    if (key.kty === 'RSA' && typeof key.n === 'string' && typeof key.e === 'string') {
      return {
        algorithm: 'RSA-SHA256',
        keyData: createPublicKey({ key, format: 'jwk' }).export({ type: 'spki', format: 'pem' }) as string,
      };
    }
    if (key.kty === 'EC' && key.crv === 'P-256' && typeof key.x === 'string' && typeof key.y === 'string') {
      return {
        algorithm: 'sha256',
        keyData: createPublicKey({ key, format: 'jwk' }).export({ type: 'spki', format: 'pem' }) as string,
      };
    }
  } catch {
    return null;
  }
  return null;
}

export class OidcTokenError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'OidcTokenError';
  }
}

/**
 * Vérifie intégralement un jeton ID : structure, algorithme, signature JWKS,
 * émetteur (gabarit {tenantid} toléré), audience, fenêtre temporelle et nonce.
 */
export function verifyIdToken(input: {
  idToken: string;
  issuer: string;
  audience: string;
  nonce: string;
  jwks: Map<string, Jwk>;
  now?: number;
  clockSkewSeconds?: number;
}): IdTokenClaims {
  const parts = input.idToken.split('.');
  if (parts.length !== 3) {
    throw new OidcTokenError('malformed_token', 'Jeton ID malformé.');
  }
  const [headerPart, payloadPart, signaturePart] = parts;

  let header: { alg?: unknown; kid?: unknown };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(base64UrlDecode(headerPart).toString('utf8'));
    payload = JSON.parse(base64UrlDecode(payloadPart).toString('utf8'));
  } catch {
    throw new OidcTokenError('malformed_token', 'Jeton ID illisible.');
  }
  if (header.alg !== 'RS256' && header.alg !== 'ES256') {
    throw new OidcTokenError('weak_algorithm', `Algorithme de jeton refusé : ${String(header.alg)}.`);
  }
  const jwk = typeof header.kid === 'string' ? input.jwks.get(header.kid) : undefined;
  if (!jwk) {
    throw new OidcTokenError('unknown_key', 'Clé de signature inconnue du fournisseur.');
  }
  if ((header.alg === 'RS256' && jwk.kty !== 'RSA') || (header.alg === 'ES256' && jwk.kty !== 'EC')) {
    throw new OidcTokenError('unsupported_key', 'La clé ne correspond pas à l’algorithme du jeton.');
  }
  const pem = jwkToPemLike(jwk);
  if (!pem) {
    throw new OidcTokenError('unsupported_key', 'Type de clé de signature non pris en charge.');
  }
  const verified = createVerify(pem.algorithm)
    .update(`${headerPart}.${payloadPart}`)
    .verify(
      header.alg === 'ES256' ? { key: pem.keyData, dsaEncoding: 'ieee-p1363' } : pem.keyData,
      base64UrlDecode(signaturePart),
    );
  if (!verified) {
    throw new OidcTokenError('bad_signature', 'Signature du jeton invalide.');
  }

  const skew = input.clockSkewSeconds ?? 60;
  const now = input.now ?? Math.floor(Date.now() / 1000);
  // Entra ID publie un émetteur avec gabarit {tenantid} : l'identité réelle
  // dépend du claim tid du jeton.
  const expectedIssuers = new Set([input.issuer]);
  if (input.issuer.includes('{tenantid}') && typeof payload.tid === 'string') {
    expectedIssuers.add(input.issuer.replace('{tenantid}', payload.tid));
  }
  if (payload.iss !== input.issuer && !expectedIssuers.has(payload.iss as string)) {
    throw new OidcTokenError('bad_issuer', 'Émetteur du jeton inattendu.');
  }
  // Constat S7 : « aud » chaîne ou tableau (RFC 7519) ; plusieurs audiences
  // exigent « azp » égal au client (OpenID Connect Core 3.1.3.7).
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(input.audience)
    || (payload.azp !== undefined && payload.azp !== input.audience)
    || (audiences.length > 1 && payload.azp === undefined)) {
    throw new OidcTokenError('bad_audience', 'Jeton émis pour une autre application.');
  }
  if (typeof payload.exp !== 'number' || payload.exp + skew < now) {
    throw new OidcTokenError('expired', 'Jeton expiré.');
  }
  if (typeof payload.iat !== 'number' || payload.iat - skew > now) {
    throw new OidcTokenError('not_yet_valid', 'Jeton émis dans le futur.');
  }
  if (payload.nonce !== input.nonce) {
    throw new OidcTokenError('bad_nonce', 'Nonce invalide — rejeu suspecté.');
  }
  // OpenID Connect Core §2 : identifiant obligatoire, chaîne ASCII ≤255.
  if (typeof payload.sub !== 'string' || !payload.sub.length || payload.sub.length > 255
    || Array.from(payload.sub).some((character) => character.charCodeAt(0) > 127)) {
    throw new OidcTokenError('bad_subject', 'Identifiant du compte fournisseur invalide.');
  }
  const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : null;
  if (payload.email_verified === true && email === null) {
    throw new OidcTokenError('missing_email', 'Jeton sans adresse email vérifiée exploitable.');
  }
  return {
    sub: payload.sub,
    email,
    emailVerified: typeof payload.email_verified === 'boolean' ? payload.email_verified : null,
    name: typeof payload.name === 'string' ? payload.name : null,
  };
}

// ── État signé (cookie temporaire) et PKCE ─────────────────────────────────

export const OIDC_STATE_COOKIE = 'tempo_oidc_state';
export const OIDC_STATE_TTL_SECONDS = 600;

export interface OidcStatePayload {
  state: string;
  nonce: string;
  codeVerifier: string;
  organizationId: string;
  configurationFingerprint: string;
  expiresAt: number;
}

function stateHmacKey(clientSecret: string): Buffer {
  return createHash('sha256').update(`tempo-oidc:${clientSecret}`).digest();
}

export function encodeOidcState(
  clientSecret: string,
  payload: Omit<OidcStatePayload, 'expiresAt'> & { expiresAt?: number },
): { cookieValue: string; payload: OidcStatePayload } {
  const full: OidcStatePayload = {
    state: payload.state,
    nonce: payload.nonce,
    codeVerifier: payload.codeVerifier,
    organizationId: payload.organizationId,
    configurationFingerprint: payload.configurationFingerprint,
    expiresAt: payload.expiresAt ?? Math.floor(Date.now() / 1000) + OIDC_STATE_TTL_SECONDS,
  };
  const body = base64UrlEncode(Buffer.from(JSON.stringify(full), 'utf8'));
  const signature = createHmac('sha256', stateHmacKey(clientSecret)).update(body).digest('base64url');
  return { cookieValue: `${body}.${signature}`, payload: full };
}

export function decodeOidcState(
  clientSecret: string,
  cookieValue: string | undefined,
  expectedState: string | undefined,
  now: number = Math.floor(Date.now() / 1000),
): OidcStatePayload {
  if (!cookieValue || !expectedState) {
    throw new OidcTokenError('missing_state', 'Session de connexion SSO introuvable. Recommencez.');
  }
  const [body, signature] = cookieValue.split('.');
  if (!body || !signature) {
    throw new OidcTokenError('malformed_state', 'Session de connexion SSO invalide.');
  }
  const expected = createHmac('sha256', stateHmacKey(clientSecret)).update(body).digest();
  const provided = Buffer.from(signature.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    throw new OidcTokenError('bad_state', 'Session de connexion SSO altérée. Recommencez.');
  }
  const payload = JSON.parse(base64UrlDecode(body).toString('utf8')) as OidcStatePayload;
  if (
    typeof payload.organizationId !== 'string'
    || !payload.organizationId
    || typeof payload.configurationFingerprint !== 'string'
    || !payload.configurationFingerprint
  ) {
    throw new OidcTokenError('malformed_state', 'Session de connexion SSO incomplète. Recommencez.');
  }
  if (payload.expiresAt < now) {
    throw new OidcTokenError('expired_state', 'Connexion SSO expirée. Recommencez.');
  }
  const stateBuffer = Buffer.from(payload.state, 'utf8');
  const expectedBuffer = Buffer.from(expectedState, 'utf8');
  if (stateBuffer.length !== expectedBuffer.length || !timingSafeEqual(stateBuffer, expectedBuffer)) {
    throw new OidcTokenError('bad_state', 'Réponse SSO incohérente. Recommencez.');
  }
  return payload;
}

function base64UrlEncode(value: Buffer): string {
  return value.toString('base64url');
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function pkceChallenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier).digest('base64url');
}

/** URL d'autorisation complète (ordre des paramètres stable, testable). */
export function buildAuthorizationUrl(input: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUrl: string;
  scopes: string;
  state: string;
  nonce: string;
  codeChallenge: string;
}): string {
  const url = new URL(input.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUrl);
  url.searchParams.set('scope', input.scopes);
  url.searchParams.set('state', input.state);
  url.searchParams.set('nonce', input.nonce);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}
