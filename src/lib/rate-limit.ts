// Limiteur de débit générique (fenêtre fixe en mémoire, process unique).
//
// Même modèle que la limitation de login (src/server/auth.ts) : un compteur par
// clé, une fenêtre fixe, et un balayage amorti des clés expirées pour que la
// table ne grossisse pas indéfiniment (les clés sont fournies par le client).
//
// Ce module est PUR (aucune I/O, aucun import Next) : il est testable seul et
// ne sait rien des sessions ni des routes — c'est l'appelant qui construit la
// clé. En process unique (Next standalone, 1 worker), l'état en mémoire est
// cohérent ; si un jour on passe multi-worker, il faudra un store partagé
// (Redis) — le contrat de `takeRateLimit` ne change pas.

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();
const SWEEP_EVERY = 1000;
let writesSinceSweep = 0;

function sweepExpired(now: number): void {
  if (++writesSinceSweep < SWEEP_EVERY) return;
  writesSinceSweep = 0;
  for (const [key, entry] of buckets) {
    if (entry.resetAt < now) buckets.delete(key);
  }
}

export type RateLimitResult =
  | { allowed: true; remaining: number; retryAfterSec: 0 }
  | { allowed: false; remaining: 0; retryAfterSec: number };

/**
 * Incrémente et vérifie un compteur pour une clé, sur une fenêtre fixe.
 *
 * @param key      identifiant stable (ex. `api:<session>:<route>`)
 * @param limit    nombre de requêtes autorisées sur la fenêtre (>= 1)
 * @param windowMs durée de la fenêtre en ms (> 0)
 *
 * @returns `allowed: true` si la requête passe (avec le quota restant),
 *          `allowed: false` sinon (avec la seconde d'attente conseillée).
 */
export function takeRateLimit(key: string, limit: number, windowMs: number): RateLimitResult {
  const now = Date.now();
  sweepExpired(now);
  const entry = buckets.get(key);
  if (!entry || entry.resetAt < now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: Math.max(0, limit - 1), retryAfterSec: 0 };
  }
  entry.count += 1;
  if (entry.count <= limit) {
    return { allowed: true, remaining: limit - entry.count, retryAfterSec: 0 };
  }
  return { allowed: false, remaining: 0, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
}

/** Lecture sans incrément : le budget de la clé est-il déjà épuisé ? */
export function rateLimitExhausted(key: string, limit: number): boolean {
  const entry = buckets.get(key);
  return !!entry && entry.resetAt >= Date.now() && entry.count >= limit;
}

/** Réinitialise l'état interne — réservé aux tests. */
export function __resetRateLimitForTests(): void {
  buckets.clear();
  writesSinceSweep = 0;
}
