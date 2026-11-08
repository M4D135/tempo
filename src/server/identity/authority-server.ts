// Serveur interne de l'autorité d'identité commune.
//
// C'est la VRAIE partie serveur du produit partagé : il lit/écrit le magasin
// IdentitySubject et répond avec des codes HTTP explicites. Les route handlers
// Next (/api/internal/identity/*) délèguent ici. La protection repose sur :
//   - DEUX jetons distincts : le jeton de LECTURE (DEV) ne peut qu'authentifier et
//     lire un état ; le jeton d'ÉCRITURE (hôte) est seul à pouvoir muter le
//     magasin. Un client qui ne détient que le jeton de lecture ne peut donc ni
//     créer, ni réinitialiser, ni désactiver, ni supprimer une identité PROD ;
//   - l'exposition interne uniquement (Caddy bloque /api/internal — vérifié par
//     test sur le Caddyfile versionné) ;
//   - comparaison des jetons à temps constant, plafond de taille de corps et
//     limitation de débit par IP et par opération.
//
// Codes : 401 = identifiants refusés (authenticate) ; 403 = jeton absent, incorrect
// ou sans droit sur l'opération ; 404 = sujet inconnu ; 409 = adresse déjà prise ;
// 400 = saisie invalide ; 413 = corps trop volumineux ; 429 = débit dépassé ;
// 503 = autorité non configurée (jetons absents ou dupliqués). Une panne
// d'infrastructure n'est JAMAIS rendue comme un refus d'identifiants : le client
// la traduit en indisponibilité technique, sans incrémenter le compteur utilisateur.

import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { normalizeLogin } from '@/server/domain/login-identifier';
import type { Prisma } from '@/generated/prisma/client';
import {
  authenticateSubject,
  createSubject,
  getSubjectStatus,
  subjectOriginOrganizationSlug,
  type StoreClient,
  type SubjectStatus,
} from './store';
import {
  hostChangePassword,
  hostDelete,
  hostSetEmail,
  hostSetPassword,
  hostSetStatus,
} from './host-writes';
import {
  authorityAuthBlockMs,
  authorityAuthRateLimit,
  authorityRateWindowMs,
  clientToken,
  hostToken,
  identityMaxBodyBytes,
} from './config';

export type IdentityOperation =
  | 'authenticate'
  | 'get-status'
  | 'create'
  | 'set-password'
  | 'change-password'
  | 'set-status'
  | 'delete'
  | 'set-email';

type TokenRole = 'read' | 'host';

const OPERATION_ROLE: Record<IdentityOperation, TokenRole> = {
  authenticate: 'read',
  'get-status': 'read',
  // TOUTE écriture du magasin est réservée à l'hôte, y compris le changement par
  // preuve d'identité : la mission limite le jeton de lecture à authenticate et
  // get-status. Une personne qui veut changer son mot de passe partagé le fait
  // dans l'environnement principal (le profil DEV l'indique), jamais par une
  // route appelée depuis DEV avec le jeton que DEV détient.
  'change-password': 'host',
  create: 'host',
  'set-password': 'host',
  'set-status': 'host',
  delete: 'host',
  'set-email': 'host',
};

const OPERATIONS = new Set<string>(Object.keys(OPERATION_ROLE));

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

/** Comparaison à temps constant : les deux valeurs sont d'abord hachées, ce qui
 *  égalise la longueur comparée et ne révèle ni la longueur ni le contenu. */
export function constantTimeEquals(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

function bearer(request: Request): string {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? '';
}

// ── Limitation de débit (en mémoire, process unique, bornée en mémoire) ──────
//
// Seuls les ÉCHECS d'authentification consomment le quota : vingt connexions
// légitimes ne doivent pas épuiser le droit de se connecter de tout un
// environnement. Le compteur est attaché à la CIBLE visée (login ou identifiant
// du sujet), donc un matraquage sur un compte ne pénalise pas les autres, et un
// plafond par source ne compte également que les échecs. La source est le dernier
// saut de `x-forwarded-for`, c'est-à-dire celui ajouté par le mandataire de
// confiance : un client ne peut pas choisir cette valeur pour se créer un quota
// vierge. Les erreurs techniques (5xx, panne de configuration) ne sont jamais
// comptées comme de mauvais identifiants.

const hits = new Map<string, { count: number; resetAt: number; blockedUntil?: number }>();
const MAX_TRACKED_KEYS = 10_000;

function sweepExpired(now: number): void {
  if (hits.size <= MAX_TRACKED_KEYS) return;
  for (const [key, entry] of hits) if (entry.resetAt < now) hits.delete(key);
  // Tout est récent : on borne quand même la mémoire en sacrifiant les plus anciens.
  if (hits.size > MAX_TRACKED_KEYS) {
    for (const key of hits.keys()) {
      hits.delete(key);
      if (hits.size <= MAX_TRACKED_KEYS / 2) break;
    }
  }
}

/** Lecture du compteur sans le faire grimper (le quota n'est consommé qu'à l'échec).
 *  Une cible qui a épuisé son quota est tenue à l'écart pendant un écran borné :
 *  le devineur ne gagne qu'une tentative par écran, la personne légitime revient
 *  dès cet écran passé (et une connexion réussie efface tout). */
function overLimit(key: string, limit: number): boolean {
  if (limit <= 0) return false;
  const now = Date.now();
  sweepExpired(now);
  const entry = hits.get(key);
  if (!entry || entry.resetAt < now) return false;
  if (entry.count < limit) return false;
  return entry.blockedUntil === undefined || entry.blockedUntil > now;
}

function recordFailure(key: string): void {
  const now = Date.now();
  sweepExpired(now);
  const entry = hits.get(key);
  if (!entry || entry.resetAt < now) {
    hits.set(key, { count: 1, resetAt: now + authorityRateWindowMs() });
    return;
  }
  entry.count += 1;
  if (entry.count >= authorityAuthRateLimit()) entry.blockedUntil = now + authorityAuthBlockMs();
}

function clearFailures(key: string): void {
  hits.delete(key);
}

/** Purge les compteurs (tests). */
export function resetIdentityRateLimits(): void {
  hits.clear();
}

/** Nombre de compteurs retenus (test de la borne mémoire). */
export function identityRateLimitEntries(): number {
  return hits.size;
}

/**
 * Source déclarée par le mandataire. CETTE VALEUR N'EST PAS DIGNES DE CONFIANCE :
 * sur l'appel boucle locale DEV → PROD, aucun mandataire authentifié ne la pose et
 * un détenteur de jeton peut la changer à chaque tentative. Elle ne sert qu'au
 * plafond global « meilleur effort » ; la borne qui protège un compte
 * (`targetKey`) n'en dépend jamais.
 */
function clientKey(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (!forwarded) return 'peer';
  const hops = forwarded.split(',');
  return hops[hops.length - 1]?.trim() || 'peer';
}

/** Clé de la CIBLE : ce que l'appelant essaie d'atteindre, volontairement
 *  indépendante de la source. Un appelant qui fait tourner son en-tête
 *  `x-forwarded-for` ne doit pas pouvoir offrir à un même compte un quota
 *  renouvelé à chaque tentative. Hachée : aucune adresse email en mémoire. */
function targetKey(operation: IdentityOperation, body: unknown): string {
  const record = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  // Même normalisation que authenticateSubject : des espaces périphériques
  // ne doivent pas créer plusieurs quotas pour une seule identité du magasin.
  const target = typeof record.login === 'string' ? normalizeLogin(record.login)
    : typeof record.subjectId === 'string' ? record.subjectId
    : typeof record.email === 'string' ? record.email
    : 'none';
  return `${operation}:target:${createHash('sha256').update(target.toLowerCase()).digest('hex').slice(0, 16)}`;
}

/** Plafond global par source : meilleur effort (l'en-tête n'est pas authentifié),
 *  il ne sert qu'à freiner un matraquage large, jamais de borne par compte. */
function sourceKey(operation: IdentityOperation, source: string): string {
  return `${operation}:source:${source}`;
}

/**
 * Corps lu AU FUR ET À MESURE : la lecture s'arrête dès que le plafond est
 * dépassé, au lieu de charger une requête géante avant de la refuser.
 */
async function readJson(request: Request):
  Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const limit = identityMaxBodyBytes();
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > limit) {
    return { ok: false, response: json(413, { error: 'payload_too_large' }) };
  }
  let text = '';
  let received = 0;
  try {
    if (request.body) {
      const reader = request.body.getReader();
      const chunks: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > limit) {
          await reader.cancel().catch(() => {});
          return { ok: false, response: json(413, { error: 'payload_too_large' }) };
        }
        chunks.push(value);
      }
      // Le corps est assemblé en OCTETS (la limite porte sur les octets, pas sur
      // les caractères) puis décodé en UNE passe : un décodage par fragment avec
      // `stream: false` détruit tout caractère multi-octets coupé entre deux
      // fragments, ce qui ferait échouer la connexion d'une personne dont le mot
      // de passe contient un accent.
      const bytes = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      text = new TextDecoder().decode(bytes);
    }
  } catch {
    return { ok: false, response: json(400, { error: 'unreadable_body' }) };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, response: json(400, { error: 'invalid_json' }) };
  }
}

const loginSchema = z.object({
  login: z.string().min(1).max(320),
  password: z.string().min(1).max(200),
});
const createSchema = z.object({
  email: z.string().min(3).max(320),
  password: z.string().min(10).max(200),
});
const setPasswordSchema = z.object({
  subjectId: z.string().min(1).max(64),
  password: z.string().min(10).max(200),
});
const changePasswordSchema = z.object({
  subjectId: z.string().min(1).max(64),
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(10).max(200),
});
const setStatusSchema = z.object({
  subjectId: z.string().min(1).max(64),
  status: z.enum(['ACTIVE', 'DISABLED']),
});
const subjectIdSchema = z.object({ subjectId: z.string().min(1).max(64) });
const setEmailSchema = z.object({
  subjectId: z.string().min(1).max(64),
  email: z.string().min(3).max(320),
});

export interface AuthorityDeps {
  /** Magasin injecté (tests) ; par défaut le singleton applicatif. */
  store?: StoreClient;
  /** Exécute une opération dans une transaction du magasin. Les mutations qui
   *  exigent un verrou (changement sur preuve) sont REFUSÉES sans lui : échec
   *  fermé plutôt qu'écriture non sérialisée. */
  transact?: <R>(fn: (tx: Prisma.TransactionClient) => Promise<R>) => Promise<R>;
  /** Configuration SERVEUR des jetons, injectée par les tests d'intégration qui
   *  font tourner le client et l'hôte dans le même processus. En production les
   *  route handlers n'injectent rien : les valeurs viennent de l'environnement du
   *  seul processus hôte. Injecter ces valeurs ne court-circuite AUCUNE garde : le
   *  rôle requis, la comparaison à temps constant, le débit et la taille restent
   *  appliqués exactement comme en production. */
  tokens?: { read: string; write: string };
}

/**
 * Traite une opération d'identité. `op` vient du CHEMIN de la route, jamais du
 * corps : un client ne peut pas choisir l'opération ni le rôle requis.
 */
export async function handleIdentityOperation(
  op: string,
  request: Request,
  deps: AuthorityDeps = {},
): Promise<Response> {
  if (!OPERATIONS.has(op)) return json(404, { error: 'unknown_operation' });
  const operation = op as IdentityOperation;

  const read = deps.tokens ? deps.tokens.read : clientToken();
  const write = deps.tokens ? deps.tokens.write : hostToken();
  if (!read) return json(503, { error: 'authority_not_configured' });
  // Un jeton unique pour les deux rôles efface la séparation : les mutations
  // sont refusées plutôt que d'être ouvertes au premier client configuré.
  if (OPERATION_ROLE[operation] === 'host' && (!write || write === read)) {
    return json(503, { error: 'mutations_disabled' });
  }

  const presented = bearer(request);
  const authorized = OPERATION_ROLE[operation] === 'host'
    ? Boolean(write) && constantTimeEquals(presented, write)
    : constantTimeEquals(presented, read) || (Boolean(write) && constantTimeEquals(presented, write));
  if (!authorized) return json(403, { error: 'forbidden' });

  // Le corps est lu AVANT la décision de débit : la clé de limitation dépend de la
  // cible réellement visée (login ou identifiant du sujet), pas d'une simple IP.
  const parsedBody = await readJson(request);
  if (!parsedBody.ok) return parsedBody.response;
  const raw = parsedBody.value;
  const store = deps.store;

  const source = clientKey(request);
  const target = targetKey(operation, raw);
  const origin = sourceKey(operation, source);
  if (overLimit(target, authorityAuthRateLimit()) || overLimit(origin, authorityAuthRateLimit() * 20)) {
    return json(429, { error: 'rate_limited' });
  }

  const response = await dispatch(operation, raw, store, deps);
  // Seuls les refus d'identifiants consomment le quota ; une panne technique ou
  // une erreur de saisie n'est pas imputée à la personne.
  if (response.status === 401) {
    recordFailure(target);
    recordFailure(origin);
  } else if (response.status < 400) {
    clearFailures(target);
  }
  return response;
}

async function dispatch(
  operation: IdentityOperation,
  raw: unknown,
  store: StoreClient | undefined,
  deps: AuthorityDeps,
): Promise<Response> {
  switch (operation) {
    case 'authenticate': {
      const parsed = loginSchema.safeParse(raw);
      if (!parsed.success) return json(400, { error: 'invalid_input' });
      const subject = await authenticateSubject(parsed.data.login, parsed.data.password, store);
      if (!subject) return json(401, { error: 'invalid_credentials' });
      // L'organisation d'origine est renvoyée par l'hôte : le client DEV peut ainsi
      // vérifier la provenance sans jamais laisser le navigateur choisir un tenant.
      // Comme authenticateSubject, le lecteur d'origine utilise le magasin
      // applicatif lorsque la route n'injecte pas de client de test.
      const organizationSlug = await subjectOriginOrganizationSlug(subject.id, store);
      return json(200, {
        subjectId: subject.id, email: subject.email, version: subject.version, organizationSlug,
      });
    }
    case 'get-status': {
      const parsed = subjectIdSchema.safeParse(raw);
      if (!parsed.success) return json(400, { error: 'invalid_input' });
      const subject = await getSubjectStatus(parsed.data.subjectId, store);
      if (!subject) return json(404, { error: 'unknown_subject' });
      return json(200, { status: subject.status, version: subject.version });
    }
    case 'create': {
      const parsed = createSchema.safeParse(raw);
      if (!parsed.success) return json(400, { error: 'invalid_input' });
      const result = await createSubject({ email: parsed.data.email, password: parsed.data.password }, store);
      // Conflit : le sujet existe déjà et n'est PAS renvoyé. Sans cette règle,
      // create→set-password permettrait de prendre la main sur un compte existant.
      if (result.kind === 'conflict') return json(409, { error: 'subject_exists' });
      return json(201, { subjectId: result.subject.id });
    }
    case 'set-password': {
      const parsed = setPasswordSchema.safeParse(raw);
      if (!parsed.success) return json(400, { error: 'invalid_input' });
      if (!deps.transact) return json(503, { error: 'authority_not_configured' });
      // Sujet ET empreinte locale écrits ensemble : une route qui n'écrirait que le
      // magasin laisserait la personne se reconnecter avec son ancien mot de passe.
      const outcome = await deps.transact((tx) => hostSetPassword(parsed.data.subjectId, parsed.data.password, tx));
      if (outcome.kind === 'unknown') return json(404, { error: 'unknown_subject' });
      if (outcome.kind === 'inactive') return json(409, { error: 'subject_inactive' });
      return json(200, { version: outcome.version });
    }
    case 'change-password': {
      const parsed = changePasswordSchema.safeParse(raw);
      if (!parsed.success) return json(400, { error: 'invalid_input' });
      if (!deps.transact) return json(503, { error: 'authority_not_configured' });
      // Preuve d'identité vérifiée DANS la transaction, sous verrou de la ligne :
      // deux changements simultanés ne peuvent plus être acceptés tous les deux.
      const outcome = await deps.transact((tx) => hostChangePassword(
        parsed.data.subjectId, parsed.data.currentPassword, parsed.data.newPassword, tx,
      ));
      if (outcome.kind === 'unknown') return json(404, { error: 'unknown_subject' });
      if (outcome.kind === 'inactive') return json(401, { error: 'invalid_credentials' });
      return json(200, { version: outcome.version });
    }
    case 'set-status': {
      const parsed = setStatusSchema.safeParse(raw);
      if (!parsed.success) return json(400, { error: 'invalid_input' });
      if (!deps.transact) return json(503, { error: 'authority_not_configured' });
      const outcome = await deps.transact((tx) => hostSetStatus(
        parsed.data.subjectId, parsed.data.status as SubjectStatus, tx,
      ));
      if (outcome.kind === 'unknown') return json(404, { error: 'unknown_subject' });
      return json(200, { version: outcome.version });
    }
    case 'delete': {
      const parsed = subjectIdSchema.safeParse(raw);
      if (!parsed.success) return json(400, { error: 'invalid_input' });
      if (!deps.transact) return json(503, { error: 'authority_not_configured' });
      const outcome = await deps.transact((tx) => hostDelete(parsed.data.subjectId, tx));
      if (outcome.kind === 'unknown') return json(404, { error: 'unknown_subject' });
      return json(200, { version: outcome.version });
    }
    case 'set-email': {
      const parsed = setEmailSchema.safeParse(raw);
      if (!parsed.success) return json(400, { error: 'invalid_input' });
      if (!deps.transact) return json(503, { error: 'authority_not_configured' });
      const outcome = await deps.transact((tx) => hostSetEmail(parsed.data.subjectId, parsed.data.email, tx));
      if (outcome.kind === 'unknown') return json(404, { error: 'unknown_subject' });
      if (outcome.kind === 'conflict') return json(409, { error: 'subject_exists' });
      return json(200, { version: outcome.version });
    }
    default:
      return json(404, { error: 'unknown_operation' });
  }
}
