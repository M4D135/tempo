// Environnement HÔTE de l'autorité : migration des comptes existants, rattachement
// contrôlé, mutations en une seule transaction et admin local de développement.
//
// Le processus est déclaré hôte (TEMPO_IDENTITY_AUTHORITY_HOST=1) : le magasin
// IdentitySubject est celui de la base de test, écrits par le code de production.
// Aucun port, aucun service, aucun mock des réponses d'autorité.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/server/db';
import { hashPassword, verifyPassword } from '@/server/auth-password';
import { identityRoute } from '@/server/identity/routes';
import { handleIdentityOperation } from '@/server/identity/authority-server';
import { loginWithPassword, getSessionUser, invalidateRevocationCache } from '@/server/auth';
import { createSubject } from '@/server/identity/store';
import type { StoreClient } from '@/server/identity/store';
import {
  changeAccountEmail,
  compensateOrphanSubject,
  detachAccountIdentity,
  linkAccountByAuthorityProof,
  migrateExistingHostCredentials,
  provisionIdentityForNewAccount,
  setAccountPassword,
  setAccountStatus,
} from '@/server/services/identity-admin';
import { provisionDevLocalAdmin, isDevLocalAdminAccount } from '@/server/services/dev-admin';
import { useSharedHost, useSharedClient, useLocalIdentity, installAuthorityTransport, type AuthorityTransport } from '../helpers/identity-sandbox';

const jar = vi.hoisted(() => ({ ip: '203.0.113.5', token: undefined as string | undefined }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: () => (jar.token ? { value: jar.token } : undefined),
    set: (_name: string, value: string) => { jar.token = value; },
    delete: () => { jar.token = undefined; },
  }),
  headers: async () => ({ get: (key: string) => (key === 'x-forwarded-for' ? jar.ip : 'vitest-agent') }),
}));
vi.mock('next/server', () => ({ after: (fn: () => unknown) => { void fn(); } }));

const RUN = `hst${Date.now()}`;
const PW = 'Passer!Word1-2026';
const READ = 'jeton-lecture';
const WRITE = 'jeton-hote';

describe('autorité partagée — environnement hôte', () => {
  let restore: (() => void) | null = null;
  let seq = 0;
  let org = '';
  let actor = '';
  let transport: AuthorityTransport | null = null;

  // Le magasin de l'autorité est la base de test elle-même, atteinte par le
  // transport en mémoire (aucun port) : les scénarios « client » exercent le
  // vrai manipulateur d'opérations et le vrai contrôle de rôle du jeton.
  beforeAll(() => {
    transport = installAuthorityTransport(db as unknown as StoreClient, { read: READ, write: WRITE });
  });

  afterAll(() => {
    transport?.restore();
    transport = null;
  });

  beforeEach(async () => {
    seq += 1;
    jar.ip = `203.0.113.${(seq % 250) + 1}`;
    jar.token = undefined;
    invalidateRevocationCache();
    restore = useSharedHost(READ, WRITE);
    process.env.TEMPO_ENV = 'dev';
    org = (await db.organization.create({ data: { name: `${RUN}-org-${seq}`, slug: `${RUN}-org-${seq}` } })).id;
    actor = (await db.user.create({
      data: {
        organizationId: org, email: `${RUN}-acteur-${seq}@corp.fr`, firstName: 'Claire', lastName: 'Fontaine',
        status: 'ACTIVE', role: 'ADMIN', isSuperAdmin: true, passwordHash: await hashPassword(PW),
      },
    })).id;
  });

  afterEach(async () => {
    invalidateRevocationCache();
    restore?.();
    restore = null;
    delete process.env.TEMPO_DEV_ADMIN_ORG;
    delete process.env.TEMPO_DEV_ADMIN_LOGIN;
    delete process.env.TEMPO_DEV_ADMIN_PASSWORD;
  });

  async function localUser(organizationId: string, email: string, password = PW, extra: Record<string, unknown> = {}) {
    return db.user.create({
      data: {
        organizationId, email, firstName: 'Ada', lastName: 'Lovelace', status: 'ACTIVE',
        passwordHash: await hashPassword(password), identitySource: 'local', ...extra,
      },
    });
  }

  it('compte existant : connexion conservée et rattachement JIT, sans saisir son mot de passe', async () => {
    const email = `${RUN}-jit-${seq}@corp.fr`;
    const user = await localUser(org, email);
    const before = await db.identitySubject.count();

    const login = await loginWithPassword(email, PW);
    expect(login.ok).toBe(true);

    const reloaded = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(reloaded.identitySource).toBe('shared');
    expect(reloaded.identitySubjectId).not.toBeNull();
    // L'empreinte locale est CONSERVÉE : le retour au mode local reste possible.
    expect(reloaded.passwordHash).toBe(user.passwordHash);

    const subject = await db.identitySubject.findUniqueOrThrow({ where: { id: reloaded.identitySubjectId! } });
    // Le sujet reprend l'empreinte déjà présente dans la base hôte : personne n'a
    // fourni le mot de passe de la personne à un administrateur.
    expect(subject.passwordHash).toBe(user.passwordHash);
    expect(subject.version).toBe(1);
    expect(await db.identitySubject.count()).toBe(before + 1);

    const audit = await db.auditEvent.findFirst({ where: { subjectId: user.id, action: 'identity.subject_migrated' } });
    expect(audit).not.toBeNull();
    // La session porte la version du sujet.
    const session = await db.session.findFirst({ where: { userId: user.id } });
    expect(session?.subjectVersion).toBe(1);
  });

  it('super-administrateur local : jamais verrouillé par la transition', async () => {
    const email = `${RUN}-root-${seq}@corp.fr`;
    const root = await localUser(org, email, PW, { role: 'ADMIN', isSuperAdmin: true });
    const login = await loginWithPassword(email, PW);
    expect(login.ok).toBe(true);
    if (login.ok) expect(login.user.id).toBe(root.id);
    const reloaded = await db.user.findUniqueOrThrow({ where: { id: root.id } });
    expect(reloaded.isSuperAdmin).toBe(true);
    expect(reloaded.identitySource).toBe('shared');
  });

  it('mauvais mot de passe : aucun rattachement, compteur de la personne respecté', async () => {
    const email = `${RUN}-mauvais-${seq}@corp.fr`;
    const user = await localUser(org, email);
    const failed = await loginWithPassword(email, 'MotDePasse!Totalement-Faux');
    expect(failed.ok).toBe(false);
    const reloaded = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(reloaded.identitySubjectId).toBeNull();
    expect(await db.identitySubject.count({ where: { email } })).toBe(0);
  });

  it('sujet déjà présent avec une autre empreinte : rattachement refusé (pas de prise de main)', async () => {
    const email = `${RUN}-vole-${seq}@corp.fr`;
    const user = await localUser(org, email);
    const hijack = await createSubject({ email, password: 'Autre!MotDePasse-9' });
    expect(hijack.kind).toBe('created');

    const refused = await loginWithPassword(email, PW);
    expect(refused.ok).toBe(false);
    const reloaded = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(reloaded.identitySubjectId).toBeNull();
    expect(reloaded.identitySource).toBe('local');
    // L'empreinte du sujet n'a pas été remplacée par celle du compte local.
    const subject = await db.identitySubject.findUniqueOrThrow({ where: { email } });
    expect(subject.passwordHash).not.toBe(user.passwordHash);
  });

  it('aucun rapprochement sur la seule égalité du courriel', async () => {
    const email = `${RUN}-egalite-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW });
    expect(subject.kind).toBe('created');
    // Compte local homonyme, NON rattaché : la connexion doit être refusée plutôt
    // que de lier automatiquement l'identité à ce compte.
    const lookalike = await db.user.create({
      data: {
        organizationId: org, email, firstName: 'Jean', lastName: 'Dupont', status: 'ACTIVE',
        passwordHash: await hashPassword('Autre!MotDePasse-1'), identitySource: 'local',
      },
    });

    const login = await loginWithPassword(email, PW);
    expect(login.ok).toBe(false);
    if (!login.ok) expect(login.error).toMatch(/rattaché/);
    const reloaded = await db.user.findUniqueOrThrow({ where: { id: lookalike.id } });
    expect(reloaded.identitySubjectId).toBeNull();
  });

  it('compte sans ligne locale : identifiants corrects mais accès refusé', async () => {
    const email = `${RUN}-sans-ligne-${seq}@corp.fr`;
    const created = await createSubject({ email, password: PW });
    expect(created.kind).toBe('created');
    const login = await loginWithPassword(email, PW);
    expect(login.ok).toBe(false);
    if (!login.ok) expect(login.error).toMatch(/aucun compte/i);
  });

  // Les deux anciens helpers « rattachement par identifiant opaque » et « compte
  // ouvert pour une identité authentifiée » sont RETIRÉS du produit : sans appelant
  // réel, ils lisaient l'état du sujet dans la base DEV (vide en client) et
  // n'offraient aucun chemin praticable. Leurs remplaçants — rattachement sur
  // preuve et ouverture contrôlée d'une ligne vierge — sont exercés dans
  // shared-identity.test.ts avec DEUX bases distinctes.

  it('hôte : statut et suppression écrivent le sujet et la ligne locale ensemble', async () => {
    const subject = await createSubject({ email: `${RUN}-statut-${seq}@corp.fr`, password: PW });
    if (subject.kind !== 'created') throw new Error('sujet non créé');
    const user = await db.user.create({
      data: {
        organizationId: org, email: subject.subject.email, firstName: 'Léa', lastName: 'Robin',
        status: 'ACTIVE', passwordHash: null, identitySubjectId: subject.subject.id, identitySource: 'shared',
      },
    });

    const result = await db.$transaction((tx) => setAccountStatus({ userId: user.id, organizationId: org, active: false, tx }));
    expect(result).toEqual({ shared: true, localOnly: false });
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).status).toBe('DISABLED');
    expect((await db.identitySubject.findUniqueOrThrow({ where: { id: subject.subject.id } })).status).toBe('DISABLED');

    const detached = await db.$transaction((tx) => detachAccountIdentity({ userId: user.id, organizationId: org, tx }));
    expect(detached.shared).toBe(true);
    const deleted = await db.identitySubject.findUniqueOrThrow({ where: { id: subject.subject.id } });
    expect(deleted.status).toBe('DELETED');
    expect(deleted.passwordHash).toBeNull();
    const reloaded = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(reloaded.identitySubjectId).toBeNull();
    expect(reloaded.identitySource).toBe('local');
  });

  it('échec de la transaction locale : aucun sujet modifié silencieusement', async () => {
    const subject = await createSubject({ email: `${RUN}-rollback-${seq}@corp.fr`, password: PW });
    if (subject.kind !== 'created') throw new Error('sujet non créé');
    const user = await db.user.create({
      data: {
        organizationId: org, email: subject.subject.email, firstName: 'Marc', lastName: 'Ferrand',
        status: 'ACTIVE', passwordHash: null, identitySubjectId: subject.subject.id, identitySource: 'shared',
      },
    });
    await expect(db.$transaction(async (tx) => {
      await setAccountStatus({ userId: user.id, organizationId: org, active: false, tx });
      throw new Error('échec simulé de la partie locale');
    })).rejects.toThrow('échec simulé');
    // Le sujet est resté actif : pas d'état divergent entre les deux écritures.
    expect((await db.identitySubject.findUniqueOrThrow({ where: { id: subject.subject.id } })).status).toBe('ACTIVE');
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).status).toBe('ACTIVE');
  });

  it('création d’identité sur l’hôte : conflit refusé, compensation des orphelins', async () => {
    const email = `${RUN}-cree-${seq}@corp.fr`;
    const first = await provisionIdentityForNewAccount({ email, password: PW });
    expect(first.subjectId).not.toBeNull();
    await expect(provisionIdentityForNewAccount({ email, password: 'Autre!MotDePasse-2' }))
      .rejects.toMatchObject({ code: 'identity_exists', status: 409 });

    // Compensation idempotente : un sujet tout juste créé est supprimé…
    const orphan = await provisionIdentityForNewAccount({ email: `${RUN}-orphelin-${seq}@corp.fr`, password: PW });
    await compensateOrphanSubject(orphan.subjectId);
    expect(await db.identitySubject.count({ where: { id: orphan.subjectId! } })).toBe(0);
    // … un sujet déjà muté ne l'est pas (qqn d'autre s'en sert).
    const used = await provisionIdentityForNewAccount({ email: `${RUN}-utilise-${seq}@corp.fr`, password: PW });
    await db.identitySubject.update({ where: { id: used.subjectId! }, data: { version: { increment: 1 } } });
    await compensateOrphanSubject(used.subjectId);
    expect(await db.identitySubject.count({ where: { id: used.subjectId! } })).toBe(1);
    await compensateOrphanSubject(null);
  });

  it('adresse partagée : transaction exigée et collision refusée', async () => {
    const subject = await createSubject({ email: `${RUN}-email-${seq}@corp.fr`, password: PW });
    if (subject.kind !== 'created') throw new Error('sujet non créé');
    const user = await db.user.create({
      data: {
        organizationId: org, email: subject.subject.email, firstName: 'Nicolas', lastName: 'Bertrand',
        status: 'ACTIVE', passwordHash: null, identitySubjectId: subject.subject.id, identitySource: 'shared',
      },
    });
    await expect(changeAccountEmail({ userId: user.id, organizationId: org, email: `${RUN}-nouvel-${seq}@corp.fr` }))
      .rejects.toMatchObject({ code: 'identity_tx_required' });

    const taken = await createSubject({ email: `${RUN}-pris-${seq}@corp.fr`, password: PW });
    if (taken.kind !== 'created') throw new Error('sujet non créé');
    await expect(db.$transaction((tx) => changeAccountEmail({
      userId: user.id, organizationId: org, email: taken.subject.email, tx,
    }))).rejects.toMatchObject({ code: 'identity_exists' });

    const renamed = await db.$transaction((tx) => changeAccountEmail({
      userId: user.id, organizationId: org, email: `${RUN}-final-${seq}@corp.fr`, tx,
    }));
    expect(renamed.shared).toBe(true);
    expect((await db.identitySubject.findUniqueOrThrow({ where: { id: subject.subject.id } })).email)
      .toBe(`${RUN}-final-${seq}@corp.fr`);
  });

  it('admin local DEV : réservé à dev, secret hors source, borné à l’organisation', async () => {
    restore?.();
    restore = useSharedClient(READ);
    process.env.TEMPO_DEV_ADMIN_ORG = org;
    process.env.TEMPO_DEV_ADMIN_LOGIN = `${RUN}-admin`;
    process.env.TEMPO_DEV_ADMIN_PASSWORD = 'Secret!Local-Dev-2026';

    // Aucun secret → refus explicite, aucun compte créé.
    delete process.env.TEMPO_DEV_ADMIN_PASSWORD;
    await expect(provisionDevLocalAdmin({ id: actor, organizationId: org }))
      .rejects.toMatchObject({ code: 'dev_admin_secret' });
    process.env.TEMPO_DEV_ADMIN_PASSWORD = 'Secret!Local-Dev-2026';

    // Secret trop court.
    process.env.TEMPO_DEV_ADMIN_PASSWORD = 'court';
    await expect(provisionDevLocalAdmin({ id: actor, organizationId: org }))
      .rejects.toMatchObject({ code: 'dev_admin_secret' });
    process.env.TEMPO_DEV_ADMIN_PASSWORD = 'Secret!Local-Dev-2026';

    // Acteur non super-administrateur.
    const plain = await localUser(org, `${RUN}-ordinaire-${seq}@corp.fr`);
    await expect(provisionDevLocalAdmin({ id: plain.id, organizationId: org }))
      .rejects.toMatchObject({ code: 'forbidden' });

    // Identifiant déjà pris par un compte ordinaire (même clé de connexion).
    process.env.TEMPO_DEV_ADMIN_LOGIN = `${RUN}-occupe`;
    await db.user.create({
      data: {
        organizationId: org, email: `${RUN}-occupe`, firstName: 'Ordinaire', lastName: 'Compte',
        status: 'ACTIVE', passwordHash: await hashPassword(PW), identitySource: 'local',
      },
    });
    await expect(provisionDevLocalAdmin({ id: actor, organizationId: org }))
      .rejects.toMatchObject({ code: 'dev_admin_collision' });
    process.env.TEMPO_DEV_ADMIN_LOGIN = `${RUN}-admin`;

    // Hors environnement dev : refusé.
    process.env.TEMPO_ENV = 'prod';
    await expect(provisionDevLocalAdmin({ id: actor, organizationId: org }))
      .rejects.toMatchObject({ code: 'dev_admin_environment' });
    process.env.TEMPO_ENV = 'dev';

    const result = await provisionDevLocalAdmin({ id: actor, organizationId: org });
    expect(result.created).toBe(true);
    const admin = await db.user.findUniqueOrThrow({ where: { email: `${RUN}-admin` } });
    expect(admin.identitySource).toBe('dev-local');
    expect(admin.isSuperAdmin).toBe(true);
    expect(admin.organizationId).toBe(org);

    // Idempotent : le même provisionnement ne crée pas de doublon.
    const again = await provisionDevLocalAdmin({ id: actor, organizationId: org });
    expect(again.created).toBe(false);
    expect(await db.user.count({ where: { email: `${RUN}-admin` } })).toBe(1);

    // Seul le CLIENT DEV configuré pour cette organisation accepte le secours local.
    process.env.TEMPO_DEV_ADMIN_ORG = org;
    restore?.();
    restore = useSharedClient(READ);
    // En mode partagé, ce compte se connecte sur son empreinte locale.
    const login = await loginWithPassword(`${RUN}-admin`, 'Secret!Local-Dev-2026');
    expect(login.ok).toBe(true);
    if (login.ok) expect(login.user.id).toBe(admin.id);
    // Le mauvais mot de passe ne donne rien, et aucun repli sur un autre compte.
    expect((await loginWithPassword(`${RUN}-admin`, 'Mauvais!MotDePasse')).ok).toBe(false);
    expect(isDevLocalAdminAccount({ identitySource: 'dev-local' })).toBe(true);
    expect(isDevLocalAdminAccount({ identitySource: 'shared' })).toBe(false);
  });

  it('admin local : jamais de chemin de secours si le compte n’est pas éligible', async () => {
    process.env.TEMPO_DEV_ADMIN_LOGIN = `${RUN}-absent`;
    process.env.TEMPO_DEV_ADMIN_PASSWORD = 'Secret!Local-Dev-2026';
    // Aucun compte « admin » éligible : échec, sans repli sur l'autorité.
    const login = await loginWithPassword(`${RUN}-absent`, 'Secret!Local-Dev-2026');
    expect(login.ok).toBe(false);
    // Un compte ordinaire portant cet identifiant ne devient pas admin local.
    await db.user.create({
      data: {
        organizationId: org, email: `${RUN}-absent`, firstName: 'Faux', lastName: 'Admin',
        status: 'ACTIVE', passwordHash: await hashPassword('Secret!Local-Dev-2026'), identitySource: 'local',
      },
    });
    const impersonation = await loginWithPassword(`${RUN}-absent`, 'Secret!Local-Dev-2026');
    expect(impersonation.ok).toBe(false);
  });

  it('client DEV : aucune mutation du magasin, les droits restent locaux', async () => {
    restore?.();
    restore = useSharedClient(READ);
    const subject = await db.identitySubject.create({
      data: { email: `${RUN}-client-${seq}@corp.fr`, passwordHash: await hashPassword(PW), status: 'ACTIVE' },
    });
    const user = await db.user.create({
      data: {
        organizationId: org, email: subject.email, firstName: 'Claire', lastName: 'Fontaine',
        status: 'ACTIVE', passwordHash: null, identitySubjectId: subject.id, identitySource: 'shared',
      },
    });
    const before = await db.identitySubject.findUniqueOrThrow({ where: { id: subject.id } });

    // Mutations réservées à l'hôte : refus explicite, aucun appel réseau.
    await expect(db.$transaction((tx) => changeAccountEmail({
      userId: user.id, organizationId: org, email: `${RUN}-change-${seq}@corp.fr`, tx,
    }))).rejects.toMatchObject({ code: 'identity_host_only' });
    await expect(provisionIdentityForNewAccount({ email: `${RUN}-cree-client-${seq}@corp.fr`, password: PW }))
      .rejects.toMatchObject({ code: 'identity_host_only' });
    await expect(db.$transaction((tx) => setAccountPassword({
      userId: user.id, organizationId: org, password: 'Attaquant!Dev-42', mustChangePassword: false, tx,
    }))).rejects.toMatchObject({ code: 'identity_host_only' });

    // Statut et suppression restent STRICTEMENT locaux : ils ne doivent pas
    // pouvoir bloquer la connexion d'une personne en PROD.
    const status = await db.$transaction((tx) => setAccountStatus({ userId: user.id, organizationId: org, active: false, tx }));
    expect(status).toEqual({ shared: true, localOnly: true });
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).status).toBe('DISABLED');

    const after = await db.identitySubject.findUniqueOrThrow({ where: { id: subject.id } });
    expect(after.status).toBe(before.status);
    expect(after.version).toBe(before.version);
    expect(after.email).toBe(before.email);
    expect(after.passwordHash).toBe(before.passwordHash);
  });

  it('préparation de l’hôte : un compte jamais reconnecté se connecte ensuite depuis DEV', async () => {
    const email = `${RUN}-prepare-${seq}@corp.fr`;
    const user = await localUser(org, email);
    // Avant la bascule, l'autorité ne connaît pas ce compte : depuis DEV, la
    // connexion serait refusée (le magasin ne contient que les sujets).
    expect(await db.identitySubject.count({ where: { email } })).toBe(0);

    const report = await migrateExistingHostCredentials();
    expect(report.migrated).toBeGreaterThanOrEqual(1);

    const reloaded = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(reloaded.identitySource).toBe('shared');
    expect(reloaded.identitySubjectId).not.toBeNull();
    const subject = await db.identitySubject.findUniqueOrThrow({ where: { id: reloaded.identitySubjectId! } });
    // Le sujet reprend l'empreinte DÉJÀ présente : aucun mot de passe saisi.
    expect(subject.passwordHash).toBe(user.passwordHash);
    expect(subject.version).toBe(1);

    // Idempotent : relancer ne recrée ni ne remute rien.
    const again = await migrateExistingHostCredentials();
    expect(again.migrated).toBe(0);
    expect(await db.identitySubject.count({ where: { email } })).toBe(1);
    expect((await db.identitySubject.findUniqueOrThrow({ where: { id: reloaded.identitySubjectId! } })).version).toBe(1);

    // Le compte, jamais connecté depuis l'activation, peut maintenant se connecter.
    const login = await loginWithPassword(email, PW);
    expect(login.ok).toBe(true);
    if (login.ok) expect(login.user.id).toBe(user.id);
  });

  it('préparation de l’hôte : simulation sans écriture, conflit jamais écrasé', async () => {
    const email = `${RUN}-sec-${seq}@corp.fr`;
    const user = await localUser(org, email);
    const dry = await migrateExistingHostCredentials({ dryRun: true });
    expect(dry.scanned).toBeGreaterThanOrEqual(1);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).identitySubjectId).toBeNull();
    expect(await db.identitySubject.count({ where: { email } })).toBe(0);

    // Adresse déjà portée par un sujet d'une AUTRE empreinte : conflit signalé,
    // le sujet existant n'est pas écrasé et le compte reste non rattaché.
    const hijacked = `${RUN}-sec-conflit-${seq}@corp.fr`;
    const other = await localUser(org, hijacked);
    const squatter = await createSubject({ email: hijacked, password: 'Autre!MotDePasse-7' });
    if (squatter.kind !== 'created') throw new Error('sujet non créé');
    const squatterHash = (await db.identitySubject.findUniqueOrThrow({ where: { id: squatter.subject.id } })).passwordHash;

    // La SIMULATION doit annoncer le conflit réel : une simulation qui compterait
    // tout comme préparé donnerait un feu vert faux avant la bascule.
    const dryConflict = await migrateExistingHostCredentials({ dryRun: true });
    expect(dryConflict.conflicts).toBeGreaterThanOrEqual(1);
    expect((await db.user.findUniqueOrThrow({ where: { id: other.id } })).identitySubjectId).toBeNull();
    expect((await db.identitySubject.findUniqueOrThrow({ where: { id: squatter.subject.id } })).passwordHash)
      .toBe(squatterHash);

    const report = await migrateExistingHostCredentials();
    expect(report.conflicts).toBeGreaterThanOrEqual(1);
    expect((await db.user.findUniqueOrThrow({ where: { id: other.id } })).identitySubjectId).toBeNull();
    expect((await db.identitySubject.findUniqueOrThrow({ where: { id: squatter.subject.id } })).passwordHash)
      .toBe(squatterHash);
  });

  it('préparation de l’hôte : refusée depuis un client, et jamais sur un compte dev-local', async () => {
    restore?.();
    restore = useSharedClient(READ);
    process.env.TEMPO_DEV_ADMIN_ORG = org;
    process.env.TEMPO_DEV_ADMIN_LOGIN = `${RUN}-prepare-admin`;
    process.env.TEMPO_DEV_ADMIN_PASSWORD = 'Secret!Local-Dev-2026';
    await provisionDevLocalAdmin({ id: actor, organizationId: org });
    const devAdmin = await db.user.findUniqueOrThrow({ where: { email: `${RUN}-prepare-admin` } });

    restore?.();
    restore = useSharedClient(READ);
    await expect(migrateExistingHostCredentials()).rejects.toMatchObject({ code: 'identity_host_only' });

    restore?.();
    restore = useSharedHost(READ, WRITE);
    await migrateExistingHostCredentials();
    // Le compte admin local de développement n'est pas adossé au magasin commun.
    expect((await db.user.findUniqueOrThrow({ where: { id: devAdmin.id } })).identitySource).toBe('dev-local');
    expect(await db.identitySubject.count({ where: { email: devAdmin.email } })).toBe(0);
  });

  it('concurrence migration JIT × réinitialisation : le sujet porte toujours l’empreinte courante', async () => {
    const email = `${RUN}-race-mdp-${seq}@corp.fr`;
    const user = await localUser(org, email);
    const NEW = 'Neuf!MotDePasse-2026';

    await Promise.all([
      loginWithPassword(email, PW),
      db.$transaction((tx) => setAccountPassword({
        userId: user.id, organizationId: org, password: NEW, mustChangePassword: false, tx,
      })),
    ]);

    const reloaded = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    if (reloaded.identitySubjectId) {
      const subject = await db.identitySubject.findUniqueOrThrow({ where: { id: reloaded.identitySubjectId } });
      // Invariant : jamais d'empreinte périmée dans le magasin.
      expect(subject.passwordHash).toBe(reloaded.passwordHash);
    }
    // L'ancien mot de passe ne doit plus ouvrir la porte une fois réinitialisé.
    expect((await loginWithPassword(email, PW)).ok).toBe(false);
    expect((await loginWithPassword(email, NEW)).ok).toBe(true);
  });

  it('concurrence migration JIT × désactivation : aucun sujet authentifiable laissé', async () => {
    const email = `${RUN}-race-statut-${seq}@corp.fr`;
    const user = await localUser(org, email);

    await Promise.all([
      loginWithPassword(email, PW),
      db.$transaction((tx) => setAccountStatus({ userId: user.id, organizationId: org, active: false, tx })),
    ]);

    const reloaded = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(reloaded.status).toBe('DISABLED');
    if (reloaded.identitySubjectId) {
      // Un sujet ne peut pas rester actif alors que le compte est désactivé.
      const subject = await db.identitySubject.findUniqueOrThrow({ where: { id: reloaded.identitySubjectId } });
      expect(subject.status).not.toBe('ACTIVE');
    }
    // Conséquence observable : la personne ne peut plus se connecter.
    expect((await loginWithPassword(email, PW)).ok).toBe(false);
  });

  it('rattachement sur preuve : la personne elle-même, sans mot de passe porté par un admin', async () => {
    restore?.();
    restore = useSharedClient(READ);
    const email = `${RUN}-preuve-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW });
    if (subject.kind !== 'created') throw new Error('sujet non créé');
    const user = await localUser(org, email, 'MotDePasse!Local-9');

    // Mauvais mot de passe auprès de l'autorité : rien n'est modifié.
    const wrong = await linkAccountByAuthorityProof({
      userId: user.id, organizationId: org, login: email, password: 'Mauvais!MotDePasse',
    });
    expect(wrong).toEqual({ ok: false, reason: 'invalid_credentials' });
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).identitySubjectId).toBeNull();

    const ok = await linkAccountByAuthorityProof({
      userId: user.id, organizationId: org, login: email, password: PW,
    });
    expect(ok.ok).toBe(true);

    const reloaded = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(reloaded.identitySubjectId).toBe(subject.subject.id);
    expect(reloaded.identitySource).toBe('shared');
    // Plus d'empreinte locale : le magasin commun devient la source de vérité.
    expect(reloaded.passwordHash).toBeNull();
    // Idempotent.
    expect((await linkAccountByAuthorityProof({ userId: user.id, organizationId: org, login: email, password: PW })).ok).toBe(true);
    // La connexion passe désormais par l'autorité, avec le mot de passe principal.
    expect((await loginWithPassword(email, 'MotDePasse!Local-9')).ok).toBe(false);
    expect((await loginWithPassword(email, PW)).ok).toBe(true);
  });

  it('rattachement sur preuve : refusé hors correspondance d’adresse, privilégié ou identité déjà prise', async () => {
    restore?.();
    restore = useSharedClient(READ);
    const subject = await createSubject({ email: `${RUN}-preuve-2-${seq}@corp.fr`, password: PW });
    if (subject.kind !== 'created') throw new Error('sujet non créé');

    // Adresse authentifiée différente de celle du compte local : refus (pas de
    // rattachement croisé), même avec un mot de passe principal valide.
    const stranger = await localUser(org, `${RUN}-autre-fiche-${seq}@corp.fr`);
    expect(await linkAccountByAuthorityProof({
      userId: stranger.id, organizationId: org, login: subject.subject.email, password: PW,
    })).toEqual({ ok: false, reason: 'email_mismatch' });
    expect((await db.user.findUniqueOrThrow({ where: { id: stranger.id } })).identitySubjectId).toBeNull();

    // Compte privilégié : refusé.
    const root = await localUser(org, `${RUN}-prive-preuve-${seq}@corp.fr`, 'X', { role: 'ADMIN', isSuperAdmin: true });
    expect(await linkAccountByAuthorityProof({
      userId: root.id, organizationId: org, login: subject.subject.email, password: PW,
    })).toEqual({ ok: false, reason: 'privileged' });

    // Identité déjà portée par un autre compte de l'organisation.
    const holder = await localUser(org, `${RUN}-porteur-${seq}@corp.fr`);
    await db.user.update({ where: { id: holder.id }, data: { identitySubjectId: subject.subject.id, identitySource: 'shared' } });
    const rival = await localUser(org, subject.subject.email);
    expect(await linkAccountByAuthorityProof({
      userId: rival.id, organizationId: org, login: subject.subject.email, password: PW,
    })).toEqual({ ok: false, reason: 'identity_taken' });

    // Compte d'une autre organisation : hors périmètre, refusé.
    const otherOrg = (await db.organization.create({ data: { name: `${RUN}-o3-${seq}`, slug: `${RUN}-o3-${seq}` } })).id;
    const foreign = await localUser(otherOrg, `${RUN}-preuve-3-${seq}@corp.fr`);
    expect(await linkAccountByAuthorityProof({
      userId: foreign.id, organizationId: org, login: subject.subject.email, password: PW,
    })).toEqual({ ok: false, reason: 'not_found' });
    expect((await db.user.findUniqueOrThrow({ where: { id: foreign.id } })).identitySubjectId).toBeNull();
  });

  it('mode local : comportement historique inchangé, aucun sujet créé', async () => {
    restore?.();
    restore = useLocalIdentity();
    const email = `${RUN}-local-${seq}@corp.fr`;
    const user = await localUser(org, email);
    const login = await loginWithPassword(email, PW);
    expect(login.ok).toBe(true);
    const reloaded = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(reloaded.identitySubjectId).toBeNull();
    expect(reloaded.identitySource).toBe('local');
    expect(await db.identitySubject.count({ where: { email } })).toBe(0);
    const session = await db.session.findFirst({ where: { userId: user.id } });
    expect(session?.subjectVersion).toBeNull();
    expect(await getSessionUser()).not.toBeNull();
  });

  it('revue 2 : reset par route hôte conserve le mot de passe local de retour arrière', async () => {
    const email = `${RUN}-route-coherence-${seq}@corp.fr`;
    const user = await localUser(org, email);
    expect((await loginWithPassword(email, PW)).ok).toBe(true);
    const linked = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    const next = 'NouveauMotDePasse!2026';
    const response = await identityRoute('set-password', new Request('http://autorite.identity.test/api/internal/identity/identities/set-password', {
      method: 'POST', headers: { authorization: `Bearer ${WRITE}`, 'content-type': 'application/json' },
      body: JSON.stringify({ subjectId: linked.identitySubjectId, password: next }),
    }));
    expect(response.status).toBe(200);
    const updated = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(await verifyPassword(next, updated.passwordHash!)).toBe(true);
    expect(await verifyPassword(PW, updated.passwordHash!)).toBe(false);
  });

  // Les voies d'écriture sont testées par la ROUTE réelle (rôle du jeton compris),
  // pas seulement par le service de plus haut niveau : c'est la route qui laissait
  // le magasin et la ligne locale diverger.
  async function hostCall(operation: string, body: unknown): Promise<Response> {
    return identityRoute(operation, new Request(
      `http://autorite.identity.test/api/internal/identity/identities/${operation}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${WRITE}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    ));
  }

  it('revue 2 : reset par la route exige le jeton d’hôte et ne réactive jamais un sujet désactivé', async () => {
    const email = `${RUN}-route-no-reactivate-${seq}@corp.fr`;
    const user = await localUser(org, email);
    expect((await loginWithPassword(email, PW)).ok).toBe(true);
    const linked = await db.user.findUniqueOrThrow({ where: { id: user.id } });

    // Le jeton de lecture ne peut pas réinitialiser.
    const forbidden = await identityRoute('set-password', new Request(
      'http://autorite.identity.test/api/internal/identity/identities/set-password', {
        method: 'POST', headers: { authorization: `Bearer ${READ}`, 'content-type': 'application/json' },
        body: JSON.stringify({ subjectId: linked.identitySubjectId, password: 'Tentative!Dev-2026' }),
      },
    ));
    expect(forbidden.status).toBe(403);

    // Désactivation, puis reset : accepté mais JAMAIS réactivé, le compte reste fermé.
    expect((await hostCall('set-status', { subjectId: linked.identitySubjectId, status: 'DISABLED' })).status).toBe(200);
    expect((await db.identitySubject.findUniqueOrThrow({ where: { id: linked.identitySubjectId! } })).status).toBe('DISABLED');
    const reset = await hostCall('set-password', { subjectId: linked.identitySubjectId, password: 'Reactivation!2026' });
    expect(reset.status).toBe(200);
    expect((await db.identitySubject.findUniqueOrThrow({ where: { id: linked.identitySubjectId! } })).status).toBe('DISABLED');
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).status).toBe('DISABLED');
    expect((await loginWithPassword(email, PW)).ok).toBe(false);
    // Le nouveau mot de passe lui-même n'ouvre rien tant que le statut est fermé.
    expect((await loginWithPassword(email, 'Reactivation!2026')).ok).toBe(false);
  });

  it('revue 2 : changement de mot de passe par la route garde le sujet et la ligne locale alignés', async () => {
    const email = `${RUN}-route-change-${seq}@corp.fr`;
    const user = await localUser(org, email);
    expect((await loginWithPassword(email, PW)).ok).toBe(true);
    const linked = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    const next = 'ChangeParRoute!2026';

    // Écriture du magasin : jeton d'hôte uniquement, même avec la preuve du mot de
    // passe courant. Le jeton de lecture de DEV ne peut pas muter (revue 1, A2).
    const denied = await identityRoute('change-password', new Request(
      'http://autorite.identity.test/api/internal/identity/auth/change-password', {
        method: 'POST',
        headers: { authorization: `Bearer ${READ}`, 'content-type': 'application/json' },
        body: JSON.stringify({ subjectId: linked.identitySubjectId, currentPassword: PW, newPassword: 'ParJetonLecture!2026' }),
      },
    ));
    expect(denied.status).toBe(403);
    expect((await loginWithPassword(email, 'ParJetonLecture!2026')).ok).toBe(false);

    const response = await identityRoute('change-password', new Request(
      'http://autorite.identity.test/api/internal/identity/auth/change-password', {
        method: 'POST',
        headers: { authorization: `Bearer ${WRITE}`, 'content-type': 'application/json' },
        body: JSON.stringify({ subjectId: linked.identitySubjectId, currentPassword: PW, newPassword: next }),
      },
    ));
    expect(response.status).toBe(200);

    const updated = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    const subject = await db.identitySubject.findUniqueOrThrow({ where: { id: linked.identitySubjectId! } });
    // Même empreinte des deux côtés : le retour arrière ne doit pas rendre l'ancien
    // mot de passe utilisable.
    expect(updated.passwordHash).toBe(subject.passwordHash);
    expect(await verifyPassword(next, updated.passwordHash!)).toBe(true);
    expect(await verifyPassword(PW, updated.passwordHash!)).toBe(false);
    expect((await loginWithPassword(email, PW)).ok).toBe(false);
    expect((await loginWithPassword(email, next)).ok).toBe(true);
  });

  it('revue 2 : suppression par la route détache la ligne locale SANS empreinte de secours', async () => {
    const email = `${RUN}-route-delete-${seq}@corp.fr`;
    const user = await localUser(org, email);
    expect((await loginWithPassword(email, PW)).ok).toBe(true);
    const linked = await db.user.findUniqueOrThrow({ where: { id: user.id } });

    expect((await hostCall('delete', { subjectId: linked.identitySubjectId })).status).toBe(200);
    const updated = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(updated.identitySubjectId).toBeNull();
    expect(updated.passwordHash).toBeNull();
    expect(updated.status).toBe('DISABLED');
    // Repasser en mode local ne doit pas ressusciter l'ancien mot de passe.
    expect((await loginWithPassword(email, PW)).ok).toBe(false);
    expect((await db.identitySubject.findUniqueOrThrow({ where: { id: linked.identitySubjectId! } })).passwordHash).toBeNull();
  });

  it('revue 2 : adresse changée par la route garde les deux lignes cohérentes, collision refusée', async () => {
    const email = `${RUN}-route-email-${seq}@corp.fr`;
    const user = await localUser(org, email);
    expect((await loginWithPassword(email, PW)).ok).toBe(true);
    const linked = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    const moved = `${RUN}-route-email-moved-${seq}@corp.fr`;

    expect((await hostCall('set-email', { subjectId: linked.identitySubjectId, email: moved })).status).toBe(200);
    const updated = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(updated.email).toBe(moved);
    expect((await db.identitySubject.findUniqueOrThrow({ where: { id: linked.identitySubjectId! } })).email).toBe(moved);
    expect((await loginWithPassword(moved, PW)).ok).toBe(true);

    // Collision avec une fiche existante : rien n'est déplacé, aucune fusion.
    const other = await localUser(org, `${RUN}-route-email-other-${seq}@corp.fr`);
    const clash = await hostCall('set-email', { subjectId: linked.identitySubjectId, email: other.email });
    expect(clash.status).toBe(409);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).email).toBe(moved);
    expect((await db.identitySubject.findUniqueOrThrow({ where: { id: linked.identitySubjectId! } })).email).toBe(moved);
  });

  it('revue 2 : mutation sans transacteur = refus net, aucune écriture partielle', async () => {
    const email = `${RUN}-route-no-tx-${seq}@corp.fr`;
    const user = await localUser(org, email);
    expect((await loginWithPassword(email, PW)).ok).toBe(true);
    const linked = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    const before = await db.identitySubject.findUniqueOrThrow({ where: { id: linked.identitySubjectId! } });

    const response = await handleIdentityOperation('set-password', new Request(
      'http://autorite.identity.test/api/internal/identity/identities/set-password', {
        method: 'POST',
        headers: { authorization: `Bearer ${WRITE}`, 'content-type': 'application/json' },
        body: JSON.stringify({ subjectId: linked.identitySubjectId, password: 'SansTransaction!2026' }),
      },
    ), { store: db as unknown as StoreClient, tokens: { read: READ, write: WRITE } });
    expect(response.status).toBe(503);
    const after = await db.identitySubject.findUniqueOrThrow({ where: { id: linked.identitySubjectId! } });
    expect(after.passwordHash).toBe(before.passwordHash);
    expect(after.version).toBe(before.version);
  });

});
