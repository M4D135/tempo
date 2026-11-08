// Configuration SERVEUR de l'autorité d'identité commune DEV/PROD.
//
// Toutes ces valeurs viennent de l'environnement du processus : aucun champ ne
// peut être choisi par le navigateur. Le mode « local » (défaut) est le
// comportement historique : les empreintes restent dans User.passwordHash.
//
// Rôles tenus par le processus (déclarés par l'exploitant, jamais par un client) :
//   - hôte de l'autorité  : TEMPO_IDENTITY_AUTHORITY_HOST=1. C'est lui qui détient
//     le magasin IdentitySubject et qui est seul à pouvoir le modifier.
//   - client (DEV)        : TEMPO_IDENTITY_AUTHORITY_URL + jeton de LECTURE. Il ne
//     peut qu'authentifier un mot de passe et lire l'état d'un sujet.
//
// Aucun secret n'est journalisé ni exposé aux utilisateurs : les valeurs ne sont
// jamais relues par l'UI, qui n'affiche que des booléens et le mode actif.

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

export type IdentityMode = 'local' | 'shared';
export type IdentityRole = 'host' | 'client';

function flag(name: string): boolean {
  return TRUTHY.has((process.env[name] ?? '').trim().toLowerCase());
}

function positiveInt(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : fallback;
}

/** Mode d'identité effectif. `TEMPO_IDENTITY_AUTHORITY` explicite prime ; sinon
 *  la présence d'une URL d'autorité suffit à basculer en mode partagé. */
export function identityMode(): IdentityMode {
  const forced = (process.env.TEMPO_IDENTITY_AUTHORITY ?? '').trim().toLowerCase();
  if (forced === 'shared') return 'shared';
  if (forced === 'local') return 'local';
  return authorityBaseUrl() ? 'shared' : 'local';
}

/** Le processus est-il l'hôte du magasin (celui qui peut écrire les identités) ? */
export function isIdentityHost(): boolean {
  return identityMode() === 'shared' && flag('TEMPO_IDENTITY_AUTHORITY_HOST');
}

export function identityRole(): IdentityRole {
  return isIdentityHost() ? 'host' : 'client';
}

export function authorityBaseUrl(): string {
  return (process.env.TEMPO_IDENTITY_AUTHORITY_URL ?? '').trim();
}

/**
 * Préfixe sous lequel Next sert réellement les routes de l'autorité. Contrairement
 * à une convention de nommage, c'est un fait vérifiable : `src/app/api/internal/
 * identity/**\/route.ts`. Un client qui l'ignore appelle une route inexistante et
 * confond ensuite un 404 de routage avec une panne d'authentification.
 */
export const AUTHORITY_API_PREFIX = '/api/internal/identity';

/**
 * Chemin de chaque opération, RELATIF à `AUTHORITY_API_PREFIX`. Ces huit lignes
 * sont le contrat des routes : elles sont écrites une seule fois, ici, et aucune
 * n'est jamais assemblée à partir d'une valeur venant de l'appelant.
 */
export const AUTHORITY_OPERATIONS = {
  authenticate: '/authenticate',
  'get-status': '/identities/get-status',
  create: '/identities',
  'set-password': '/identities/set-password',
  'change-password': '/identities/change-password',
  'set-status': '/identities/status',
  delete: '/identities/delete',
  'set-email': '/identities/set-email',
} as const;

export type AuthorityOperation = keyof typeof AUTHORITY_OPERATIONS;

/**
 * Interprétation de `TEMPO_IDENTITY_AUTHORITY_URL`. Deux formes, et deux seules,
 * désignent la même base d'autorité :
 *
 *   1. l'origine seule — `http://127.0.0.1:3400` : c'est la configuration SERVIE
 *      et celle qu'exige la garde d'exploitation du VPS ;
 *   2. la base API complète — `http://127.0.0.1:3400/api/internal/identity`,
 *      avec ou sans slash final : c'est celle que fournit le pack Linux.
 *
 * Le schéma, l'hôte et le port restent STRICTEMENT ceux configurés : l'URL est
 * reconstruite depuis les composants de `URL`, jamais par concaténation du texte
 * reçu. Un chemin inattendu, une query ou un fragment est donc refusé au lieu
 * d'être silencieusement collé devant les routes — c'est ce qui empêche une
 * configuration de détourner les jetons vers un chemin arbitraire.
 */
export type AuthorityBase =
  | { readonly ok: true; readonly base: string }
  | { readonly ok: false; readonly reason: 'malformed' | 'outside-api' };

export function authorityApiBase(raw: string = authorityBaseUrl()): AuthorityBase {
  if (!raw) return { ok: false, reason: 'malformed' };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: 'malformed' };
  if (!parsed.hostname) return { ok: false, reason: 'malformed' };
  // Une autorité d'identité ne se configure pas avec des paramètres : les refuser
  // plutôt que de les laisser passer dans l'URL d'une requête authentifiée.
  if (parsed.search || parsed.hash) return { ok: false, reason: 'malformed' };
  if (parsed.username || parsed.password) return { ok: false, reason: 'malformed' };
  const origin = `${parsed.protocol}//${parsed.host}`;
  const path = parsed.pathname.replace(/\/+$/, '');
  if (path === '' || path === AUTHORITY_API_PREFIX) {
    return { ok: true, base: `${origin}${AUTHORITY_API_PREFIX}` };
  }
  return { ok: false, reason: 'outside-api' };
}

/** Jeton de LECTURE (authenticate + get-status) : c'est celui que DEV détient. */
export function clientToken(): string {
  return (process.env.TEMPO_IDENTITY_AUTHORITY_TOKEN ?? '').trim();
}

/** Jeton d'ÉCRITURE, détenu par le seul hôte. Sert aux routes internes de
 *  mutation (outillage d'exploitation) ; DEV ne doit jamais le configurer. */
export function hostToken(): string {
  return (process.env.TEMPO_IDENTITY_HOST_TOKEN ?? '').trim();
}

export function authorityTimeoutMs(): number {
  return positiveInt('TEMPO_IDENTITY_AUTHORITY_TIMEOUT_MS', 4000);
}

/** Corps maximal accepté par les routes internes (les requêtes d'identité sont
 *  minuscules : une requête plus grosse est une anomalie, pas un cas d'usage). */
export function identityMaxBodyBytes(): number {
  return positiveInt('TEMPO_IDENTITY_MAX_BODY_BYTES', 8192);
}

/** Durée de mise en cache de l'état de révocation d'un sujet partagé. */
export function revocationTtlMs(): number {
  return positiveInt('TEMPO_IDENTITY_REVOCATION_TTL_MS', 30_000);
}

/** En panne d'autorité, une réponse obsolète n'est tolérée que pendant cette
 *  durée ; au-delà la validation partagée échoue FERMÉ (session révoquée). */
export function revocationGraceMs(): number {
  return positiveInt('TEMPO_IDENTITY_REVOCATION_GRACE_MS', 60_000);
}

/** Tentatives d'authentification acceptées par cible et par fenêtre glissante. */
export function authorityAuthRateLimit(): number {
  return positiveInt('TEMPO_IDENTITY_AUTH_RATE_LIMIT', 20);
}

/** Écran d'attente appliqué à une cible qui a épuisé son quota d'échecs. Borné :
 *  la personne légitime qui connaît son mot de passe revient au bout de ce délai,
 *  alors qu'un devineur ne gagne qu'une tentative par écran. */
export function authorityAuthBlockMs(): number {
  return positiveInt('TEMPO_IDENTITY_AUTH_BLOCK_MS', 60_000);
}

export function authorityRateWindowMs(): number {
  return positiveInt('TEMPO_IDENTITY_AUTH_RATE_WINDOW_MS', 5 * 60_000);
}

/**
 * Organisation dans laquelle une personne authentifiée auprès de l'autorité mais
 * sans ligne DEV reçoit un compte VIERGE (aucun droit hérité, aucune donnée
 * métier). Non configurée → ouverture automatique désactivée : la personne reste
 * sur « contactez votre administrateur ».
 *
 * Le tenant n'est JAMAIS choisi par le navigateur : la valeur vient du serveur, et
 * l'organisation d'origine déclarée par l'hôte doit correspondre exactement.
 */
export function devSelfProvisionOrganization(): string | null {
  const raw = (process.env.TEMPO_DEV_SELF_PROVISION_ORG ?? '').trim().toLowerCase();
  return raw.length > 0 && raw.length <= 200 ? raw : null;
}

/** Identifiant littéral du compte admin local de développement. */
export function devAdminLogin(): string {
  return (process.env.TEMPO_DEV_ADMIN_LOGIN ?? 'admin').trim().toLowerCase();
}

/** Résumé sans secret pour l'écran d'administration et les journaux. */
export interface IdentityConfigSummary {
  mode: IdentityMode;
  role: IdentityRole;
  authorityConfigured: boolean;
  clientTokenConfigured: boolean;
  hostTokenConfigured: boolean;
  /** Jeton client et jeton d'hôte identiques : configuration refusée. */
  tokensDuplicated: boolean;
  devAdminLogin: string;
}

export function identityConfigSummary(): IdentityConfigSummary {
  const client = clientToken();
  const host = hostToken();
  return {
    mode: identityMode(),
    role: identityRole(),
    authorityConfigured: Boolean(authorityBaseUrl()),
    clientTokenConfigured: Boolean(client),
    hostTokenConfigured: Boolean(host),
    tokensDuplicated: Boolean(client) && client === host,
    devAdminLogin: devAdminLogin(),
  };
}
