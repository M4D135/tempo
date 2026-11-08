// Module serveur (sessions, cookies) — ne pas importer depuis un Client Component.
import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { after } from 'next/server';
import { cache } from 'react';
import { createHash, randomBytes } from 'node:crypto';
import { db } from '@/server/db';
import { logger } from '@/lib/logger';
import { hashPassword, verifyPassword } from '@/server/auth-password';
import { normalizeLogin } from '@/server/domain/login-identifier';
import {
  getIdentityAuthority,
  IdentityUnavailableError,
  type IdentityState,
} from '@/server/identity/authority';
import { devAdminLogin, revocationGraceMs, revocationTtlMs } from '@/server/identity/config';
import { migrateLocalCredentialOnHost, provisionDevAccountFromAuthority } from '@/server/services/identity-admin';
import { currentRuntimeEnvironment } from '@/server/runtime-environment';
import type { Prisma, User } from '@/generated/prisma/client';
import { withSerializable } from '@/server/services/transactions';
import { secureAuthCookie } from '@/lib/local-http-development';

export { hashPassword, verifyPassword };

export const SESSION_COOKIE = process.env.SESSION_COOKIE_NAME || 'tempo_session';
const SESSION_TTL_HOURS = Number(process.env.SESSION_TTL_HOURS || 24 * 7);
// Hash valide coût 12 d'une valeur aléatoire jetée : bcrypt rejette un hash
// mal formé immédiatement, ce qui révélerait les comptes inexistants.
const ABSENT_PASSWORD_HASH = '$2b$12$Fiqui/6BNqhahHXgSCyRB.A1YrgtfP8GTusdO6EGbJ9FoYCYOK/ha';

/** Utilisateur sans hash de mot de passe — le seul type qui circule dans
 *  l'application. Un `User` Prisma complet reste assignable à ce type
 *  (propriété en plus tolérée en entrée de fonction), donc les services
 *  internes qui reçoivent un User complet (seed, scripts) compilent aussi. */
export type SafeUser = Omit<User, 'passwordHash'>;

export type SessionUser = SafeUser;

// ── Limitation des tentatives (en mémoire, process unique) ──────────────────

const attempts = new Map<string, { count: number; resetAt: number }>();
const MAX_ATTEMPTS = 10;
const WINDOW_MS = 15 * 60 * 1000;
const EMAIL_LOCK_IP_TIER = 3;
export const LOGIN_EMAIL_MAX = 320;
export const LOGIN_PASSWORD_MAX = 200;
const SWEEP_EVERY = 500;
let writesSinceSweep = 0;

// Les clés par IP ne sont jamais réutilisées une fois la fenêtre passée : sans
// balayage, la table grossit indéfiniment (une entrée par IP vue, et l'en-tête
// est fourni par le client). Balayage amorti toutes les SWEEP_EVERY écritures.
function sweepExpired(now: number): void {
  if (++writesSinceSweep < SWEEP_EVERY) return;
  writesSinceSweep = 0;
  for (const [key, entry] of attempts) {
    if (entry.resetAt < now) attempts.delete(key);
  }
}

/** Incrémente et vérifie un compteur (fenêtre glissante en mémoire). */
export function checkRateLimit(key: string): boolean {
  const now = Date.now();
  sweepExpired(now);
  const entry = attempts.get(key);
  if (!entry || entry.resetAt < now) {
    attempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return true;
  }
  entry.count += 1;
  return entry.count <= MAX_ATTEMPTS;
}

/** Consulte sans incrémenter. */
function isRateLimited(key: string): boolean {
  const entry = attempts.get(key);
  return !!entry && entry.resetAt >= Date.now() && entry.count >= MAX_ATTEMPTS;
}

/** Enregistre un échec. */
function recordFailure(key: string): void {
  const now = Date.now();
  sweepExpired(now);
  const entry = attempts.get(key);
  if (!entry || entry.resetAt < now) {
    attempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

/** Journal E §9 : IP et identifiant de compte haché, jamais le courriel saisi. */
export function loginAccountKey(email: string): string {
  return createHash('sha256').update(`tempo-login:${email}`).digest('hex').slice(0, 16);
}

/** Échecs en cours sur une clé. */
function failureCount(key: string): number {
  const entry = attempts.get(key);
  return entry && entry.resetAt >= Date.now() ? entry.count : 0;
}

/** Réinitialise après succès. */
function clearFailures(key: string): void {
  attempts.delete(key);
}

/**
 * IP du client, telle que vue par le dernier proxy de confiance.
 * On prend le DERNIER jeton de X-Forwarded-For : Caddy AJOUTE l'IP réelle en
 * fin de liste, alors que les jetons précédents sont fournis par le client et
 * donc falsifiables. Prérequis : Caddy est le seul saut devant l'application
 * (si un CDN est ajouté un jour, configurer trusted_proxies côté Caddy).
 */
export async function clientIp(): Promise<string> {
  const h = await headers();
  const forwarded = h.get('x-forwarded-for');
  if (!forwarded) return 'inconnue';
  const hops = forwarded.split(',');
  return hops[hops.length - 1]?.trim() || 'inconnue';
}

// ── Sessions ────────────────────────────────────────────────────────────────
//
// Jeton opaque de 32 octets ; SEUL son SHA-256 est stocké (id de ligne).
// Vol de base = sessions inutilisables ; vol du cookie = une session, pas
// l'identité. createSession ouvre les sessions ordinaires ; l'exception admin
// DEV les insère atomiquement avec la relecture de sa preuve locale.

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** `subjectVersion` : version du sujet partagé connue à la connexion (null pour
 *  un compte local ou SSO). Elle rend la révocation effective entre DEV et PROD. */
export async function createSession(userId: string, subjectVersion: number | null = null): Promise<void> {
  const token = randomBytes(32).toString('base64url');
  const h = await headers();
  await db.session.create({
    data: {
      id: hashToken(token),
      userId,
      expiresAt: new Date(Date.now() + SESSION_TTL_HOURS * 3600_000),
      userAgent: h.get('user-agent')?.slice(0, 255) ?? null,
      subjectVersion,
    },
  });
  await publishSessionCookie(token);
}

async function publishSessionCookie(token: string): Promise<void> {
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: secureAuthCookie(),
    path: '/',
    maxAge: SESSION_TTL_HOURS * 3600,
  });
}

export async function destroySession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) {
    await db.session.deleteMany({ where: { id: hashToken(token) } });
  }
  jar.delete(SESSION_COOKIE);
}

/** Exception locale unique, bornée à la configuration opérateur du tenant DEV. */
async function eligibleDevLocalAdmin(user: Pick<SessionUser,
  'id' | 'email' | 'organizationId' | 'identitySource' | 'identitySubjectId' | 'isSuperAdmin' | 'status' | 'deletedAt'
>, client: Pick<Prisma.TransactionClient, 'user'> = db): Promise<boolean> {
  const configuredOrg = (process.env.TEMPO_DEV_ADMIN_ORG ?? '').trim();
  if (currentRuntimeEnvironment() !== 'dev' || getIdentityAuthority().host || !configuredOrg
    || user.identitySource !== 'dev-local' || user.identitySubjectId !== null
    || !user.isSuperAdmin || user.status !== 'ACTIVE' || user.deletedAt
    || normalizeLogin(user.email) !== devAdminLogin()) return false;
  return Boolean(await client.user.findFirst({
    where: { id: user.id, organizationId: user.organizationId, passwordHash: { not: null },
      organization: { OR: [{ id: configuredOrg }, { slug: configuredOrg }] },
    }, select: { id: true },
  }));
}

/** Bcrypt a prouvé cette empreinte précise, avant la prise du verrou. Une
 * rotation ou révocation concurrente ne peut pas ouvrir ensuite une session
 * avec l'ancienne preuve : relecture et insertion partagent le verrou User. */
async function openDevLocalAdminSession(proved: User): Promise<SessionUser | null> {
  const token = randomBytes(32).toString('base64url');
  const h = await headers();
  const user = await withSerializable(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${proved.id} AND "organizationId" = ${proved.organizationId} FOR UPDATE`;
    const fresh = await tx.user.findFirst({ where: { id: proved.id, organizationId: proved.organizationId } });
    if (!fresh || !proved.passwordHash || fresh.passwordHash !== proved.passwordHash
      || !(await eligibleDevLocalAdmin(fresh, tx))) return null;
    await tx.session.create({ data: {
      id: hashToken(token), userId: fresh.id, subjectVersion: null,
      expiresAt: new Date(Date.now() + SESSION_TTL_HOURS * 3600_000),
      userAgent: h.get('user-agent')?.slice(0, 255) ?? null,
    } });
    const { passwordHash, ...safeUser } = fresh;
    void passwordHash;
    return safeUser;
  });
  // Aucune écriture de cookie dans une tentative transactionnelle rejouable.
  if (user) await publishSessionCookie(token);
  return user;
}

/** Utilisateur de la session courante, ou null. Mis en cache par requête.
 *  Le hash du mot de passe n'est JAMAIS exposé (omit) : il ne doit exister
 *  que dans le flux de connexion. */
export const getSessionUser = cache(async (): Promise<SessionUser | null> => {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const session = await db.session.findUnique({
    where: { id: hashToken(token) },
    include: { user: { omit: { passwordHash: true } } },
  });
  if (!session) return null;
  if (session.expiresAt < new Date()) {
    await db.session.delete({ where: { id: session.id } }).catch(() => {});
    return null;
  }
  // Un compte désactivé ou supprimé perd immédiatement sa session.
  if (session.user.status !== 'ACTIVE' || session.user.deletedAt) {
    await db.session.deleteMany({ where: { userId: session.userId } }).catch(() => {});
    return null;
  }
  // Révocation partagée : un sujet désactivé, supprimé, ou dont la version a
  // bougé dans l'AUTRE environnement (mot de passe, statut, suppression) révoque
  // la session locale. La comparaison est STRICTE dans les deux sens : une session
  // dont la version est inférieure (mutation survenue) comme supérieure (version
  // jamais atteinte par le sujet, session forgée ou altérée) est révoquée. Une
  // session ouverte sans version (avant la mise en service du magasin) n'a aucun
  // droit de contournement : elle est traitée comme périmée.
  if (getIdentityAuthority().mode === 'shared' && !(await eligibleDevLocalAdmin(session.user))) {
    // La bascule invalide aussi les anciennes sessions des comptes NON liés.
    // Leur conservation court-circuiterait toute preuve et toute révocation hôte.
    if (session.user.identitySource !== 'shared' || !session.user.identitySubjectId) {
      await db.session.deleteMany({ where: { userId: session.userId } }).catch(() => {});
      return null;
    }
    const state = await cachedSubjectState(session.user.identitySubjectId, session.subjectVersion);
    const versionMismatch = session.subjectVersion === null
      || state === null
      || state.version !== session.subjectVersion;
    if (!state || state.status !== 'ACTIVE' || versionMismatch) {
      await db.session.deleteMany({ where: { userId: session.userId } }).catch(() => {});
      return null;
    }
  }
  return session.user as SessionUser;
});

// ── Cache d'état de révocation (durée bornée, échec fermé) ───────────────────
// La révocation doit être effective sans transformer chaque requête en aller-retour
// réseau. Un court TTL borne l'obsolescence ; en panne d'autorité, une réponse
// obsolète n'est tolérée que pendant une grâce explicite, puis la validation
// partagée échoue FERMÉ (aucun cache périmé infini).
const revocationCache = new Map<string, { state: IdentityState; at: number }>();

async function cachedSubjectState(subjectId: string, notBelow?: number | null): Promise<IdentityState | null> {
  const now = Date.now();
  const hit = revocationCache.get(subjectId);
  // Un cache plus ancien que la version gravée dans la session est suspect : il
  // ferait tomber une session légitimement réouverte après un changement autorisé.
  // On relit à frais avant de conclure ; si l'autorité confirme, la session est
  // bien incohérente et sera révoquée par l'appelant.
  if (hit && hit.at + revocationTtlMs() > now && (notBelow === null || notBelow === undefined || hit.state.version >= notBelow)) {
    return hit.state;
  }
  try {
    const state = await getIdentityAuthority().state(subjectId);
    if (!state) {
      revocationCache.delete(subjectId);
      return null;
    }
    revocationCache.set(subjectId, { state, at: now });
    return state;
  } catch (error) {
    if (error instanceof IdentityUnavailableError) {
      if (hit && hit.at + revocationTtlMs() + revocationGraceMs() > now) return hit.state;
      logger.warn({ subjectId }, 'auth.revocation_unavailable');
      return null;
    }
    throw error;
  }
}

/** Purge le cache de révocation (tests, ou après une mutation locale de statut). */
export function invalidateRevocationCache(subjectId?: string): void {
  if (subjectId) revocationCache.delete(subjectId);
  else revocationCache.clear();
}

export class AuthError extends Error {
  constructor(public status: 401 | 403, message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

/**
 * Garde brute réservée au seul changement du mot de passe courant.
 *
 * Elle ne doit pas être utilisée par une autre mutation : un compte forcé à
 * renouveler son secret ne doit pouvoir appeler aucune autre action/API.
 */
export async function requirePasswordChangeUser(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) throw new AuthError(401, 'Authentification requise.');
  return user;
}

export async function requireUser(): Promise<SessionUser> {
  const user = await requirePasswordChangeUser();
  if (user.mustChangePassword) {
    throw new AuthError(
      403,
      'Vous devez choisir un nouveau mot de passe avant de continuer.',
    );
  }
  return user;
}

/** Variante pour les pages : session absente → redirection vers /login.
 * Constat S2 : un mot de passe provisoire redirige vers sa page dédiée avant
 * toute lecture ; aucune donnée métier ne part dans la réponse. */
export async function requirePageUser(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) redirect('/login');
  if (user.mustChangePassword) redirect('/mot-de-passe-provisoire');
  return user;
}

// ── Connexion / déconnexion ─────────────────────────────────────────────────

/**
 * Renouvelle la session APRÈS un rattachement ou une ouverture de compte sur preuve
 * d'autorité : la session en cours a été créée sans version de sujet (elle serait
 * supprimée dès la requête suivante par le contrôle de révocation) et les autres
 * sessions du même compte sont révoquées.
 */
export async function renewSessionForSubject(userId: string, subjectVersion: number): Promise<void> {
  await db.session.deleteMany({ where: { userId } });
  await createSession(userId, subjectVersion);
}

export async function loginWithPassword(login: string, password: string): Promise<
  { ok: true; user: SessionUser } | { ok: false; error: string }
> {
  // Constat S5 : entrées bornées avant tout calcul bcrypt.
  if (login.length > LOGIN_EMAIL_MAX || password.length > LOGIN_PASSWORD_MAX) return { ok: false, error: 'Identifiants incorrects.' };
  const normalized = normalizeLogin(login);
  const ip = await clientIp();
  // Seuls les ÉCHECS comptent — un utilisateur légitime n'est jamais bloqué
  // par ses propres connexions réussies. Plafond par email ET par adresse IP.
  if (isRateLimited(`login:${normalized}`) || isRateLimited(`login-ip:${ip}`)) {
    logger.warn({ ip, account: loginAccountKey(normalized) }, 'auth.rate_limited');
    return { ok: false, error: 'Trop de tentatives. Réessayez dans quelques minutes.' };
  }
  const recordLoginFailure = () => {
    recordFailure(`login-ip:${ip}`);
    if (failureCount(`login-ip:${ip}`) > EMAIL_LOCK_IP_TIER) recordFailure(`login:${normalized}`);
    logger.info({ ip, account: loginAccountKey(normalized) }, 'auth.login_failed');
  };

  // ── Autorité d'identité commune ────────────────────────────────────────────
  // En mode partagé, les identifiants sont vérifiés dans le magasin de l'hôte.
  // Indisponible ou mal configuré → indisponibilité technique actionnable, JAMAIS
  // de repli sur un mot de passe local et JAMAIS d'incrément du compteur de la
  // personne (un jeton mal recopié ne doit pas verrouiller des comptes).
  const authority = getIdentityAuthority();
  if (authority.mode === 'shared') {
    // Exception strictement réservée à TEMPO_ENV=dev : le compte admin local
    // dédié (identitySource='dev-local', identifiant littéral configuré hors
    // source) se connecte sur son empreinte locale, même en mode partagé. Aucun
    // autre compte, aucun autre environnement n'a ce chemin.
    if (currentRuntimeEnvironment() === 'dev' && normalized === devAdminLogin()) {
      const devUser = await db.user.findUnique({ where: { email: normalized } });
      const eligible = devUser && await eligibleDevLocalAdmin(devUser);
      if (eligible && devUser.passwordHash && (await verifyPassword(password, devUser.passwordHash))) {
        const openedUser = await openDevLocalAdminSession(devUser);
        if (!openedUser) {
          recordLoginFailure();
          return { ok: false, error: 'Identifiants incorrects.' };
        }
        clearFailures(`login:${normalized}`);
        after(() =>
          db.auditEvent.create({
            data: {
              organizationId: devUser.organizationId,
              actorId: devUser.id,
              action: 'auth.login_local_admin',
              subjectType: 'user',
              subjectId: devUser.id,
            },
          }).catch(() => {}),
        );
        return { ok: true, user: openedUser };
      }
      // Identifiant « admin » saisi sans compte local éligible : échec, jamais de repli.
      recordLoginFailure();
      return { ok: false, error: 'Identifiants incorrects.' };
    }

    let identity;
    try {
      identity = await authority.authenticate(normalized, password);
      // Migration juste-à-temps, sur l'hôte uniquement : un compte local déjà
      // présent dont le mot de passe vient d'être vérifié par bcrypt contre sa
      // propre empreinte reçoit un sujet partagé. Personne ne saisit le mot de
      // passe d'un tiers, le super-admin n'est pas verrouillé, et aucune voie
      // locale ne subsiste une fois le compte rattaché.
      if (!identity && authority.host) {
        const migrated = await migrateLocalCredentialOnHost(normalized, password);
        if (migrated) identity = migrated;
      }
    } catch (error) {
      if (error instanceof IdentityUnavailableError) {
        logger.warn({ ip, account: loginAccountKey(normalized), misconfigured: error.misconfigured }, 'auth.authority_unavailable');
        return { ok: false, error: 'Service de connexion indisponible. Réessayez dans un instant ou contactez votre administrateur.' };
      }
      throw error;
    }
    if (!identity) {
      recordLoginFailure();
      return { ok: false, error: 'Identifiants incorrects.' };
    }
    // Le sujet partagé ne donne accès qu'au compte LOCAL qui le porte : droits et
    // données métier restent bornés à l'organisation de cette ligne.
    const sharedUser = await db.user.findUnique({ where: { identitySubjectId: identity.subjectId } });
    if (!sharedUser || sharedUser.status !== 'ACTIVE' || sharedUser.deletedAt) {
      // Aucune ligne de cet environnement ne porte cette identité. Plutôt que de
      // renvoyer la personne vers un administrateur sans issue possible (aucune
      // session, donc aucun écran où se rattacher), une ouverture CONTRÔLÉE est
      // tentée : organisation désignée par le serveur, origine vérifiée auprès de
      // l'hôte, ligne vierge sans aucun droit hérité. Non configurée, on reste en
      // échec fermé — jamais de tenant choisi par le navigateur.
      if (currentRuntimeEnvironment() === 'dev' && !sharedUser) {
        let opened;
        try {
          opened = await provisionDevAccountFromAuthority({ login, password });
        } catch (error) {
          if (error instanceof IdentityUnavailableError) {
            logger.warn({ ip, account: loginAccountKey(normalized), misconfigured: error.misconfigured }, 'auth.authority_unavailable');
            return { ok: false, error: 'Service de connexion indisponible. Réessayez dans un instant ou contactez votre administrateur.' };
          }
          throw error;
        }
        if (opened.ok) {
          const openedUser = await db.user.findUnique({ where: { id: opened.userId } });
          if (openedUser && openedUser.status === 'ACTIVE' && !openedUser.deletedAt) {
            clearFailures(`login:${normalized}`);
            await createSession(openedUser.id, opened.subjectVersion);
            after(() =>
              db.auditEvent.create({
                data: {
                  organizationId: openedUser.organizationId,
                  actorId: openedUser.id,
                  action: 'auth.login_self_provisioned',
                  subjectType: 'user',
                  subjectId: openedUser.id,
                },
              }).catch(() => {}),
            );
            return { ok: true, user: openedUser as SessionUser };
          }
        }
      }
      // Aucun compte de cet environnement ne porte cette identité : ni création
      // implicite non contrôlée, ni rapprochement sur la seule égalité du courriel.
      recordLoginFailure();
      return { ok: false, error: 'Identifiants corrects, mais aucun compte de cet environnement n’est encore rattaché. Contactez votre administrateur.' };
    }
    clearFailures(`login:${normalized}`);
    await createSession(sharedUser.id, identity.version);
    after(() =>
      db.auditEvent.create({
        data: {
          organizationId: sharedUser.organizationId,
          actorId: sharedUser.id,
          action: 'auth.login',
          subjectType: 'user',
          subjectId: sharedUser.id,
        },
      }).catch(() => {}),
    );
    return { ok: true, user: sharedUser as SessionUser };
  }

  const user = await db.user.findUnique({ where: { email: normalized } });
  // Même travail bcrypt pour un compte absent ou sans mot de passe local.
  const hash = user?.passwordHash ?? ABSENT_PASSWORD_HASH;
  const valid = await verifyPassword(password, hash);
  if (!user || !user.passwordHash || !valid || user.status !== 'ACTIVE' || user.deletedAt) {
    // Constat S5 : un échec ne compte sur le courriel qu'au-delà d'un palier
    // par IP ; une seule adresse ne verrouille plus la victime ailleurs.
    recordLoginFailure();
    return { ok: false, error: 'Identifiants incorrects.' };
  }
  clearFailures(`login:${normalized}`);
  await createSession(user.id);
  // L'audit ne doit pas retarder la réponse de connexion (bcrypt est déjà
  // volontairement coûteux) : écrit après l'envoi de la réponse.
  after(() =>
    db.auditEvent.create({
      data: {
        organizationId: user.organizationId,
        actorId: user.id,
        action: 'auth.login',
        subjectType: 'user',
        subjectId: user.id,
      },
    }).catch(() => {}),
  );
  return { ok: true, user: user as SessionUser };
}
