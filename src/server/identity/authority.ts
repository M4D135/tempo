// Autorité d'identité commune DEV/PROD — côté APPELANT.
//
// Trois implémentations derrière une même interface, choisies CÔTÉ SERVEUR :
//   - `local`  : comportement historique, empreintes dans User.passwordHash ;
//   - `host`   : le processus est l'hôte du magasin (PROD) — il lit et écrit
//     IdentitySubject en process, sans passer par HTTP ;
//   - `client` : le processus est un client (DEV) — il ne peut qu'authentifier un
//     mot de passe et lire l'état d'un sujet, avec son jeton de lecture. Ses
//     méthodes de mutation lèvent IdentityForbiddenError AVANT tout appel réseau :
//     aucun code, aucun compte administrateur ni aucun secret détenu par DEV ne
//     peut modifier une identité PROD.
//
// Règle absolue (échec fermé) :
//   - à la CONNEXION, une réponse « identifiants refusés » (401) est une absence
//     d'authentification (null) — ce n'est PAS une panne ;
//   - 403 (jeton absent/périmé), 429, 5xx, réseau, délai, corps invalide = panne
//     technique : IdentityUnavailableError, sans fallback local et sans compter
//     d'échec sur le compte de la personne ;
//   - pour toute MUTATION, tout échec lève une erreur : l'appelant n'écrit rien
//     localement.

import { db } from '@/server/db';
import { logger } from '@/lib/logger';
import type { Prisma } from '@/generated/prisma/client';
import { hashPassword, verifyPassword } from '@/server/auth-password';
import { normalizeLogin } from '@/server/domain/login-identifier';
import {
  authorityBaseUrl,
  authorityApiBase,
  AUTHORITY_OPERATIONS,
  authorityTimeoutMs,
  clientToken,
  identityMode,
  isIdentityHost,
  type AuthorityOperation,
} from './config';
import type { IdentityOperation } from './authority-server';
import {
  authenticateSubject,
  createSubject,
  getSubjectStatus,
  isSubjectStatus,
  isSubjectVersion,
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

export type { SubjectStatus } from './store';

type Tx = Prisma.TransactionClient;

/** Panne technique de l'autorité : indisponible, mal configuré, débit dépassé.
 *  `misconfigured` = le jeton du client n'est pas accepté (403) : c'est une
 *  erreur de déploiement, jamais un mauvais mot de passe utilisateur. */
export class IdentityUnavailableError extends Error {
  constructor(message = 'Autorité d’identité indisponible.', public readonly misconfigured = false) {
    super(message);
    this.name = 'IdentityUnavailableError';
  }
}

/** L'identité existe déjà (collision d'adresse) : l'opération est refusée. */
export class IdentityConflictError extends Error {
  constructor(message = 'Une identité existe déjà avec cette adresse email.') {
    super(message);
    this.name = 'IdentityConflictError';
  }
}

/** Mutation refusée dans cet environnement : les identités sont écrites par le
 *  seul environnement hôte. Le message est destiné à l'administrateur. */
export class IdentityForbiddenError extends Error {
  constructor(message = 'Les identités partagées ne peuvent être modifiées que depuis l’environnement principal.') {
    super(message);
    this.name = 'IdentityForbiddenError';
  }
}

export interface AuthenticatedIdentity {
  subjectId: string;
  email: string;
  version: number;
  /**
   * Organisation d'origine déclarée par l'HÔTE (slug de l'organisation du compte
   * qui porte ce sujet dans son magasin). Utilisée pour l'ouverture contrôlée
   * d'une ligne DEV vierge : le tenant n'est jamais choisi par le navigateur.
   * `undefined` quand l'hôte ne peut pas la déterminer.
   */
  organizationSlug?: string | null;
}

export interface IdentityState {
  status: SubjectStatus;
  version: number;
}

export type CreateIdentityResult =
  | { kind: 'created'; subjectId: string | null }
  | { kind: 'conflict' };

export interface IdentityAuthority {
  readonly mode: 'local' | 'shared';
  readonly host: boolean;
  authenticate(login: string, password: string): Promise<AuthenticatedIdentity | null>;
  /** null = sujet inconnu (supprimé) : la session doit être révoquée. */
  state(subjectId: string | null): Promise<IdentityState | null>;
  createIdentity(input: { email: string; password: string; tx?: Tx }): Promise<CreateIdentityResult>;
  /** Réinitialisation par un administrateur (hôte uniquement). */
  adminSetPassword(input: { subjectId: string | null; password: string; tx?: Tx }): Promise<void>;
  /** Changement par la personne elle-même, avec preuve du mot de passe courant.
   *  `version` : nouvelle version du sujet, à reporter sur la session en cours
   *  pour que l'intéressé ne soit pas déconnecté de sa propre session. */
  changePasswordWithProof(input: {
    subjectId: string | null;
    userId: string;
    currentPassword: string;
    newPassword: string;
  }): Promise<{ ok: true; version: number } | { ok: false; reason: 'invalid_current' }>;
  setStatus(input: { subjectId: string | null; status: 'ACTIVE' | 'DISABLED' }): Promise<void>;
  deleteIdentity(input: { subjectId: string | null }): Promise<void>;
  setEmail(input: { subjectId: string | null; email: string }): Promise<void>;
}

const store: StoreClient = db;

// ── Implémentation locale (empreintes dans User) ─────────────────────────────

const localAuthority: IdentityAuthority = {
  mode: 'local',
  host: false,
  async authenticate(login, password) {
    const normalized = normalizeLogin(login);
    const user = await db.user.findUnique({
      where: { email: normalized },
      select: { id: true, email: true, passwordHash: true },
    });
    if (!user?.passwordHash) return null;
    const ok = await verifyPassword(password, user.passwordHash);
    return ok ? { subjectId: user.id, email: user.email, version: 0 } : null;
  },
  async state() {
    // En mode local, la révocation suit User.status (contrôlée par getSessionUser).
    return { status: 'ACTIVE', version: 0 };
  },
  async createIdentity() {
    return { kind: 'created', subjectId: null };
  },
  async adminSetPassword() {
    // L'empreinte locale est écrite par l'appelant dans sa transaction.
  },
  async changePasswordWithProof({ userId, currentPassword, newPassword }) {
    const full = await db.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
    if (!full?.passwordHash || !(await verifyPassword(currentPassword, full.passwordHash))) {
      return { ok: false as const, reason: 'invalid_current' as const };
    }
    await db.user.update({
      where: { id: userId },
      data: { passwordHash: await hashPassword(newPassword), mustChangePassword: false },
    });
    return { ok: true as const, version: 0 };
  },
  async setStatus() {
    // Le statut local est écrit par l'appelant dans sa transaction.
  },
  async deleteIdentity() {
    // L'anonymisation locale est conduite par l'appelant (offboarding).
  },
  async setEmail() {
    // Mode local : l'adresse est la colonne User.email.
  },
};

// ── Implémentation hôte (magasin en process) ─────────────────────────────────

const hostAuthority: IdentityAuthority = {
  mode: 'shared',
  host: true,
  async authenticate(login, password) {
    const subject = await authenticateSubject(login, password, store);
    return subject ? { subjectId: subject.id, email: subject.email, version: subject.version } : null;
  },
  async state(subjectId) {
    if (!subjectId) return null;
    const subject = await getSubjectStatus(subjectId, store);
    return subject ? { status: subject.status, version: subject.version } : null;
  },
  async createIdentity({ email, password }) {
    const result = await createSubject({ email, password }, store);
    if (result.kind === 'conflict') return { kind: 'conflict' as const };
    return { kind: 'created' as const, subjectId: result.subject.id };
  },
  async adminSetPassword({ subjectId, password }) {
    if (!subjectId) return;
    // Même voie que la route interne : sujet ET empreinte locale dans la même
    // transaction. Une écriture du seul magasin laisserait l'ancien mot de passe
    // local fonctionner au retour arrière.
    const outcome = await db.$transaction((tx) => hostSetPassword(subjectId, password, tx));
    if (outcome.kind === 'unknown') throw new IdentityUnavailableError('Identité inconnue de l’autorité : aucune modification appliquée.');
    if (outcome.kind === 'inactive') throw new IdentityUnavailableError('Identité désactivée : aucune réactivation implicite.');
  },
  async changePasswordWithProof({ subjectId, userId, currentPassword, newPassword }) {
    if (!subjectId) return { ok: false as const, reason: 'invalid_current' as const };
    // Preuve vérifiée DANS la transaction, sous verrou de la ligne du sujet, et
    // UNE seule empreinte écrite à la fois sur le sujet et sur la ligne locale :
    // deux changements simultanés ne peuvent pas s'écraser, et le retour arrière
    // vers le mode local se fait avec le mot de passe courant.
    let version = 0;
    await db.$transaction(async (tx) => {
      const outcome = await hostChangePassword(subjectId, currentPassword, newPassword, tx);
      if (outcome.kind !== 'applied') return;
      version = outcome.version;
      if (userId) {
        await tx.user.update({
          where: { id: userId },
          data: { mustChangePassword: false },
        });
      }
    });
    if (version === 0) return { ok: false as const, reason: 'invalid_current' as const };
    return { ok: true as const, version };
  },
  async setStatus({ subjectId, status }) {
    if (!subjectId) return;
    const outcome = await db.$transaction((tx) => hostSetStatus(subjectId, status, tx));
    if (outcome.kind === 'unknown') throw new IdentityUnavailableError('Identité inconnue de l’autorité : aucune modification appliquée.');
  },
  async deleteIdentity({ subjectId }) {
    if (!subjectId) return;
    const outcome = await db.$transaction((tx) => hostDelete(subjectId, tx));
    if (outcome.kind === 'unknown') throw new IdentityUnavailableError('Identité inconnue de l’autorité : aucune modification appliquée.');
  },
  async setEmail({ subjectId, email }) {
    if (!subjectId) return;
    const outcome = await db.$transaction((tx) => hostSetEmail(subjectId, email, tx));
    if (outcome.kind === 'conflict') throw new IdentityConflictError();
    if (outcome.kind === 'unknown') throw new IdentityUnavailableError('Identité inconnue de l’autorité : aucune modification appliquée.');
  },
};

// ── Implémentation cliente (DEV : lecture seule sur l'hôte) ──────────────────

interface RawResult {
  status: number;
  body: Record<string, unknown> | null;
}

/**
 * Table de correspondance utilisée par le client. Le typage `Record<IdentityOperation, …>`
 * est la garantie utile : si `authority-server.ts` gagne ou perd une opération
 * sans que les chemins suivent, `tsc` échoue ici plutôt que de laisser partir une
 * requête vers une route que personne ne sert.
 */
const SERVED_OPERATIONS: Record<IdentityOperation, string> = { ...AUTHORITY_OPERATIONS };

/**
 * URL d'une opération, construite UNE SEULE FOIS et validée avant tout appel.
 *
 * Une configuration hors contrat lève ici une erreur technique de déploiement,
 * JAMAIS une requête : partir sur `/authenticate` sans le préfixe de l'API
 * produisait un 404 que le client relisait comme une panne d'authentification,
 * et une sonde manuelle sur le bon chemin continuait de répondre « tout va
 * bien ». Le message nomme la forme attendue et ne contient ni l'URL reçue, ni
 * le jeton, ni aucun identifiant.
 */
function authorityUrlFor(operation: AuthorityOperation): string {
  if (!authorityBaseUrl()) {
    throw new IdentityUnavailableError('Aucune autorité d’identité n’est configurée.', true);
  }
  const path = (SERVED_OPERATIONS as Record<string, string | undefined>)[operation];
  if (!path) {
    throw new IdentityUnavailableError('Opération d’autorité d’identité inconnue.', true);
  }
  const base = authorityApiBase();
  if (!base.ok) {
    logger.error({ reason: base.reason }, 'auth.authority_url_off_contract');
    throw new IdentityUnavailableError(
      base.reason === 'malformed'
        ? 'URL de l’autorité d’identité illisible. Attendu : http(s)://hôte:port, ou la même origine suivie de /api/internal/identity.'
        : 'URL de l’autorité d’identité hors contrat : elle porte un chemin qui n’est pas celui de l’API interne.',
      true,
    );
  }
  return `${base.base}${path}`;
}

async function rawPost(operation: AuthorityOperation, body: unknown): Promise<RawResult> {
  // Validé AVANT la moindre requête : une configuration incohérente ne doit
  // jamais se transformer en échec d'authentification pour une personne.
  const url = authorityUrlFor(operation);
  const token = clientToken();
  if (!token) {
    throw new IdentityUnavailableError('Le jeton de l’autorité d’identité est manquant.', true);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), authorityTimeoutMs());
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
      cache: 'no-store',
    });
    if (response.status >= 500) {
      throw new IdentityUnavailableError(`Autorité d’identité injoignable (HTTP ${response.status}).`);
    }
    let parsed: Record<string, unknown> | null = null;
    if (response.status < 400 || response.status === 400 || response.status === 409) {
      try {
        parsed = (await response.json()) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }
    return { status: response.status, body: parsed };
  } catch (error) {
    if (error instanceof IdentityUnavailableError) throw error;
    throw new IdentityUnavailableError('Autorité d’identité injoignable. Réessayez ou contactez l’administrateur.');
  } finally {
    clearTimeout(timer);
  }
}

/** 403/429 = anomalie d'infrastructure (jeton, configuration, débit), jamais un
 *  mauvais mot de passe : compteur utilisateur préservé, alerte de configuration. */
function refuseAsOutage(status: number, label: string): never {
  if (status === 403) {
    logger.error({ status }, 'auth.authority_misconfigured');
    throw new IdentityUnavailableError('L’autorité d’identité refuse la connexion du service. Contactez l’administrateur.', true);
  }
  if (status === 429) {
    throw new IdentityUnavailableError('Trop de tentatives simultanées. Réessayez dans quelques minutes.');
  }
  throw new IdentityUnavailableError(`${label} impossible (HTTP ${status}). Aucune modification locale n’a été appliquée.`);
}

const clientAuthority: IdentityAuthority = {
  mode: 'shared',
  host: false,
  async authenticate(login, password) {
    const { status, body } = await rawPost('authenticate', { login: normalizeLogin(login), password });
    if (status === 401) return null;
    // Un statut inattendu d'ABORD, avant toute lecture du corps : un 403 est un
    // jeton refusé (erreur de déploiement), un 429 un problème de débit, un 404
    // une route absente. Les rendre « réponse invalide » masquerait la panne
    // derrière un vocabulaire d'authentification et ferait douter l'exploitant
    // de la personne qui se plaint de ne pas pouvoir entrer.
    if (status !== 200) refuseAsOutage(status, 'Connexion');
    // Une réponse incohérente est une PANNE technique, jamais un mot de passe
    // erroné : aucune session n'est créée et le compteur de la personne reste
    // intact. La version est exigée et strictement validée (entier de la plage du
    // schéma) : sans elle, la session ne pourrait pas être révoquée.
    if (!body || typeof body.subjectId !== 'string' || !body.subjectId) {
      throw new IdentityUnavailableError('Réponse d’authentification invalide de l’autorité.');
    }
    if (!isSubjectVersion(body.version)) {
      logger.error({ status }, 'auth.authority_version_invalid');
      throw new IdentityUnavailableError('Réponse d’authentification invalide de l’autorité.');
    }
    return {
      subjectId: body.subjectId,
      email: typeof body.email === 'string' ? body.email : normalizeLogin(login),
      version: body.version,
      // Valeur déclarée par l'hôte, jamais par le navigateur : une absence est
      // traitée comme « origine inconnue » et bloque l'ouverture automatique.
      organizationSlug: typeof body.organizationSlug === 'string' ? body.organizationSlug : null,
    };
  },
  async state(subjectId) {
    if (!subjectId) return null;
    const { status, body } = await rawPost('get-status', { subjectId });
    if (status === 404) return null;
    if (status !== 200 || !body || !isSubjectStatus(body.status) || !isSubjectVersion(body.version)) {
      if (status === 200) {
        logger.error({ status }, 'auth.authority_state_invalid');
        throw new IdentityUnavailableError('Réponse d’état invalide de l’autorité.');
      }
      refuseAsOutage(status, 'Vérification de l’état du compte');
    }
    return { status: body.status as SubjectStatus, version: body.version as number };
  },
  async createIdentity() {
    throw new IdentityForbiddenError();
  },
  async adminSetPassword() {
    throw new IdentityForbiddenError();
  },
  async changePasswordWithProof() {
    // Écriture du magasin : réservée à l'hôte, même avec le mot de passe courant.
    // Le client DEV n'a AUCUNE voie d'écriture, et aucune requête n'est émise.
    throw new IdentityForbiddenError();
  },
  async setStatus() {
    throw new IdentityForbiddenError();
  },
  async deleteIdentity() {
    throw new IdentityForbiddenError();
  },
  async setEmail() {
    throw new IdentityForbiddenError();
  },
};

export function getIdentityAuthority(): IdentityAuthority {
  if (identityMode() !== 'shared') return localAuthority;
  return isIdentityHost() ? hostAuthority : clientAuthority;
}
