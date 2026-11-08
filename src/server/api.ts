// Aides pour les routes API : erreurs problem+json cohérentes.

import { createHash } from 'node:crypto';
import { AuthError, SESSION_COOKIE, getSessionUser } from '@/server/auth';
import { DomainError } from '@/server/services/errors';
import { logger } from '@/lib/logger';
import { newRequestId } from '@/lib/request-id';
import { rateLimitExhausted, takeRateLimit } from '@/lib/rate-limit';

export function problem(status: number, title: string, detail?: string, code?: string, requestId?: string): Response {
  const headers: Record<string, string> = { 'Content-Type': 'application/problem+json; charset=utf-8' };
  if (requestId) headers['X-Request-Id'] = requestId;
  return new Response(
    JSON.stringify({ type: 'about:blank', status, title, detail, code }),
    { status, headers },
  );
}

/** Défense en profondeur anti-CSRF : les mutations exigent une origine locale. */
function crossOrigin(req: Request): boolean {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return false;
  const origin = req.headers.get('origin') ?? req.headers.get('referer');
  if (!origin) return false; // clients API sans navigateur (curl…) : SameSite protège déjà
  try {
    const allowed = new URL(process.env.APP_BASE_URL || 'http://localhost:3000');
    const got = new URL(origin);
    return got.host !== allowed.host && got.host !== req.headers.get('host');
  } catch {
    return true;
  }
}

// ── Limiteur de débit global API (P1-4, constat S4) ────────────────────────
//
// Backstop anti brute-force au-dessus de la limitation de login (qui reste plus
// stricte). Clé = adresse IP tant que la session n'est pas résolue, identifiant
// d'utilisateur ensuite ; croisée avec le gabarit de la route (un identifiant
// variable dans le chemin ne crée pas de budget neuf) ; hachée, donc de taille
// bornée quel que soit ce que fournit le client. Un cookie inventé ne donne
// aucun budget neuf : sans session valide, c'est l'IP qui compte, et une IP
// épuisée est refusée avant toute lecture de session.
//
// Les sondes de santé sont exemptées : Caddy / systemd / le load balancer les
// frappent en continu et un 429 ferait un faux incident.

const API_RATE_LIMIT_MAX = Number(process.env.API_RATE_LIMIT_MAX || 300);
const API_RATE_LIMIT_WINDOW_MS = Number(process.env.API_RATE_LIMIT_WINDOW_MS || 60_000);
const RATE_LIMIT_EXEMPT = new Set(['/api/health', '/api/ready']);

/** Dernier saut X-Forwarded-For (posé par Caddy), sinon « anon ». */
export function requestIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for');
  const last = forwarded?.split(',').at(-1)?.trim();
  return last ? last.slice(0, 64) : 'anon';
}

/** Gabarit stable : un segment qui n'est pas un mot de route devient « :id ». */
export function rateLimitRoute(pathname: string): string {
  return pathname.split('/').slice(0, 8).map((segment) => {
    let decoded: string;
    try { decoded = decodeURIComponent(segment); } catch { return ':id'; }
    // Mots de route : lettres et tirets (ou « v1 ») ; un identifiant contient des chiffres.
    return decoded === '' || (decoded.length <= 40 && /^(?:[a-z]+(?:-[a-z]+)*|v\d+)$/.test(decoded)) ? decoded : ':id';
  }).join('/');
}

export const rateLimitKey = (scope: string, actor: string, route: string) =>
  `${scope}:${createHash('sha256').update(`${actor}|${route}`).digest('base64url').slice(0, 32)}`;

function hasSessionCookie(req: Request): boolean {
  const header = req.headers.get('cookie');
  return !!header && header.split(';').some((part) => part.trim().startsWith(`${SESSION_COOKIE}=`));
}

/** Routes publiques hors handleApi (décision en un clic, flux ICS, OIDC) :
 * budget dédié par adresse IP et gabarit de route. */
export function publicRouteLimited(req: Request, scope: string, limit: number, windowMs = 60_000): boolean {
  return !takeRateLimit(rateLimitKey(scope, requestIp(req), rateLimitRoute(new URL(req.url).pathname)), limit, windowMs).allowed;
}

/** Route authentifiée coûteuse (export personnel…) : budget dédié par compte
 * et gabarit de route, plus strict que le budget global qu'il complète.
 * Rend la réponse 429 à renvoyer, ou `null` si la requête passe. */
export function userRouteLimited(req: Request, scope: string, userId: string, limit: number, windowMs: number, detail: string): Response | null {
  const rl = takeRateLimit(rateLimitKey(scope, userId, rateLimitRoute(new URL(req.url).pathname)), limit, windowMs);
  if (rl.allowed) return null;
  const res = problem(429, 'Trop de requêtes', detail, 'rate_limited');
  res.headers.set('Retry-After', String(rl.retryAfterSec));
  return res;
}

async function apiRateLimit(req: Request) {
  const route = rateLimitRoute(new URL(req.url).pathname);
  const ipKey = rateLimitKey('api-ip', requestIp(req), route);
  if (rateLimitExhausted(ipKey, API_RATE_LIMIT_MAX)) return takeRateLimit(ipKey, API_RATE_LIMIT_MAX, API_RATE_LIMIT_WINDOW_MS);
  const user = hasSessionCookie(req) ? await getSessionUser().catch(() => null) : null;
  return takeRateLimit(user ? rateLimitKey('api-user', user.id, route) : ipKey, API_RATE_LIMIT_MAX, API_RATE_LIMIT_WINDOW_MS);
}

/** Enrobe un handler : erreurs métier → problem+json, jamais de stack visible. */
export function handleApi(
  handler: (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>,
) {
  return async (req: Request, ctx: { params: Promise<Record<string, string>> }): Promise<Response> => {
    const requestId = newRequestId();
    try {
      if (crossOrigin(req)) {
        return problem(403, 'Origine refusée', 'Cette requête provient d’un autre site.', undefined, requestId);
      }
      const route = new URL(req.url).pathname;
      if (!RATE_LIMIT_EXEMPT.has(route)) {
        const rl = await apiRateLimit(req);
        if (!rl.allowed) {
          const res = problem(429, 'Trop de requêtes', 'Trop de requêtes en peu de temps. Réessayez dans un instant.', 'rate_limited', requestId);
          res.headers.set('Retry-After', String(rl.retryAfterSec));
          return res;
        }
      }
      const res = await handler(req, ctx);
      res.headers.set('X-Request-Id', requestId);
      return res;
    } catch (e) {
      if (e instanceof AuthError) {
        return problem(e.status, e.status === 401 ? 'Authentification requise' : 'Accès refusé', e.message, undefined, requestId);
      }
      if (e instanceof DomainError) {
        return problem(e.status, 'Règle métier', e.message, e.code, requestId);
      }
      logger.error({ err: e instanceof Error ? e.message : String(e), url: req.url, requestId }, 'api.unhandled');
      return problem(500, 'Erreur interne', 'Une erreur inattendue est survenue.', undefined, requestId);
    }
  };
}
