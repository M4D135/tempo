// Autorité d'identité commune — échanges RÉELS entre le client DEV et l'hôte.
//
// Deux bases indépendantes (base de test + seconde base « _test » du cluster
// loopback) et un transport en mémoire qui construit de véritables Request/
// Response et appelle le manipulateur d'opérations réel : le jeton et son rôle
// sont vérifiés par le code serveur, les mutations sont refusées au client, la
// révocation est effective entre les deux environnements. Aucun port supplémentaire
// n'est ouvert et aucune réponse d'autorité n'est fabriquée à la main.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { db } from '@/server/db';
import { hashPassword } from '@/server/auth-password';
import { createSubject, setPasswordSubject, setEmailSubject, setStatusSubject } from '@/server/identity/store';
import { getIdentityAuthority, IdentityForbiddenError, IdentityUnavailableError } from '@/server/identity/authority';
import { loginWithPassword, getSessionUser, invalidateRevocationCache, renewSessionForSubject } from '@/server/auth';
import { changeAccountEmail, linkAccountByAuthorityProof, provisionDevAccountFromAuthority } from '@/server/services/identity-admin';
import { resetIdentityRateLimits } from '@/server/identity/authority-server';
import { linkPrincipalIdentityAction } from '@/app/(app)/profil/actions';
import {
  AUTHORITY_TEST_ORIGIN,
  createDisposableStore,
  installAuthorityTransport,
  useSharedClient,
  NO_CREATEDB,
  type AuthorityTransport,
  type DisposableStore,
} from '../helpers/identity-sandbox';

const jar = vi.hoisted(() => ({ ip: '203.0.113.9', token: undefined as string | undefined }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: () => (jar.token ? { value: jar.token } : undefined),
    // createSession écrit le jeton brut dans le cookie : on le conserve pour
    // rejouer ensuite une vraie session, sans jamais le stocker en clair en base.
    set: (_name: string, value: string) => { jar.token = value; },
    delete: () => { jar.token = undefined; },
  }),
  headers: async () => ({ get: (key: string) => (key === 'x-forwarded-for' ? jar.ip : 'vitest-agent') }),
}));
vi.mock('next/server', () => ({ after: (fn: () => unknown) => { void fn(); } }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const base = process.env.DATABASE_URL;
const RUN = `sit${Date.now()}`;
const PW = 'Passer!Word1-2026';
const READ_TOKEN = 'jeton-lecture-test';
const HOST_TOKEN = 'jeton-hote-test';

describe.skipIf(!base)('autorité partagée — client DEV ↔ hôte (deux bases, transport en mémoire)', () => {
  let host: DisposableStore | null = null;
  let transport: AuthorityTransport | null = null;
  let unavailable = false;
  let restoreEnv: (() => void) | null = null;
  let seq = 0;
  let orgDev = '';

  beforeAll(async () => {
    host = await createDisposableStore(base!, 'tempo_identity_host');
    if (!host) { unavailable = true; return; }
    transport = installAuthorityTransport(host.client as never, { read: READ_TOKEN, write: HOST_TOKEN });
  }, 300_000);

  afterAll(async () => {
    transport?.restore();
    transport = null;
    await host?.close().catch(() => {});
    host = null;
  });

  beforeEach(async () => {
    seq += 1;
    jar.ip = `203.0.113.${(seq % 250) + 1}`;
    jar.token = undefined;
    invalidateRevocationCache();
    resetIdentityRateLimits();
    transport?.online();
    orgDev = (await db.organization.create({ data: { name: `${RUN}-dev-${seq}`, slug: `${RUN}-dev-${seq}` } })).id;
    restoreEnv = useSharedClient(READ_TOKEN);
  });

  afterEach(async () => {
    restoreEnv?.();
    restoreEnv = null;
    transport?.online();
    invalidateRevocationCache();
    resetIdentityRateLimits();
  });

  async function makeDevUser(organizationId: string, email: string, identitySubjectId: string | null) {
    return db.user.create({
      data: {
        organizationId,
        email,
        firstName: 'Ada',
        lastName: 'Lovelace',
        status: 'ACTIVE',
        passwordHash: null,
        identitySubjectId,
        identitySource: identitySubjectId ? 'shared' : 'local',
      },
    });
  }

  async function openSession(userId: string, subjectVersion: number | null): Promise<string> {
    const token = `${RUN}-token-${userId}-${Date.now()}`;
    await db.session.create({
      data: {
        id: createHash('sha256').update(token).digest('hex'),
        userId,
        expiresAt: new Date(Date.now() + 3_600_000),
        subjectVersion,
      },
    });
    return token;
  }

  async function post(path: string, body: unknown, token: string): Promise<Response> {
    return fetch(`${AUTHORITY_TEST_ORIGIN}/api/internal/identity${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-forwarded-for': jar.ip,
      },
      body: JSON.stringify(body),
    });
  }

  it('refuse toute mutation d’identité depuis DEV, sans appel réseau', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-victime-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW }, host!.client);
    if (subject.kind !== 'created') throw new Error('sujet de test non créé');
    const before = await host!.client.identitySubject.findUnique({ where: { id: subject.subject.id } });

    const authority = getIdentityAuthority();
    expect(authority.mode).toBe('shared');
    expect(authority.host).toBe(false);
    await expect(authority.createIdentity({ email: `${RUN}-nouveau-${seq}@corp.fr`, password: PW }))
      .rejects.toBeInstanceOf(IdentityForbiddenError);
    await expect(authority.adminSetPassword({ subjectId: subject.subject.id, password: 'Attaquant!Dev-42' }))
      .rejects.toBeInstanceOf(IdentityForbiddenError);
    await expect(authority.setStatus({ subjectId: subject.subject.id, status: 'DISABLED' }))
      .rejects.toBeInstanceOf(IdentityForbiddenError);
    await expect(authority.deleteIdentity({ subjectId: subject.subject.id }))
      .rejects.toBeInstanceOf(IdentityForbiddenError);

    // Le magasin de PROD est resté strictement intact (aucun effet de DEV).
    const after = await host!.client.identitySubject.findUnique({ where: { id: subject.subject.id } });
    expect(after?.passwordHash).toBe(before?.passwordHash);
    expect(after?.status).toBe('ACTIVE');
    expect(after?.version).toBe(before?.version);
  });

  it('le jeton de lecture ne peut pas muter le magasin ; seul le jeton d’hôte le peut', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-jeton-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW }, host!.client);
    if (subject.kind !== 'created') throw new Error('sujet de test non créé');
    const subjectId = subject.subject.id;

    for (const path of ['/identities/set-password', '/identities/status', '/identities/delete', '/identities/set-email', '/identities']) {
      const refused = await post(path, {
        subjectId,
        email: `${RUN}-autre-${seq}@corp.fr`,
        password: 'Attaquant!Dev-42',
        status: 'DISABLED',
      }, READ_TOKEN);
      expect(refused.status, path).toBe(403);
    }
    const untouched = await host!.client.identitySubject.findUnique({ where: { id: subjectId } });
    expect(untouched?.status).toBe('ACTIVE');

    // Le jeton d'hôte, que DEV ne détient pas, est la seule voie de mutation.
    const allowed = await post('/identities/status', { subjectId, status: 'DISABLED' }, HOST_TOKEN);
    expect(allowed.status).toBe(200);
    expect((await host!.client.identitySubject.findUnique({ where: { id: subjectId } }))?.status).toBe('DISABLED');
  });

  it('create sur une adresse existante est un conflit (409), jamais un sujet réutilisé', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-collision-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW }, host!.client);
    if (subject.kind !== 'created') throw new Error('sujet de test non créé');

    const duplicate = await post('/identities', { email, password: 'Pris!Par-Dev-42' }, HOST_TOKEN);
    expect(duplicate.status).toBe(409);
    const body = await duplicate.json();
    expect(body).not.toHaveProperty('subjectId');

    // L'empreinte de la victime n'a pas changé : create→set-password est impossible.
    const stored = await host!.client.identitySubject.findUnique({ where: { email } });
    expect(stored?.version).toBe(1);
    const stillWorks = await post('/authenticate', { login: email, password: PW }, READ_TOKEN);
    expect(stillWorks.status).toBe(200);
  });

  it('mêmes identifiants, deux contextes : la session reste bornée à son organisation', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-alice-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW }, host!.client);
    if (subject.kind !== 'created') throw new Error('sujet de test non créé');
    const devUser = await makeDevUser(orgDev, email, subject.subject.id);
    // Donnée métier présente uniquement côté DEV.
    const leaveType = await db.leaveType.create({ data: { organizationId: orgDev, code: 'CP', label: 'CP', requiresBalance: true } });
    await db.leaveBalanceAccount.create({ data: { userId: devUser.id, leaveTypeId: leaveType.id, periodStart: '2026-01-01', periodEnd: '2026-12-31' } });

    const login = await loginWithPassword(email, PW);
    expect(login.ok).toBe(true);
    if (login.ok) expect(login.user.organizationId).toBe(orgDev);

    // Un compte d'une autre organisation ne peut pas être atteint par ce sujet.
    const otherOrg = (await db.organization.create({ data: { name: `${RUN}-other-${seq}`, slug: `${RUN}-other-${seq}` } })).id;
    await expect(makeDevUser(otherOrg, `${RUN}-autre-${seq}@corp.fr`, subject.subject.id))
      .rejects.toThrow();

    const accounts = await db.leaveBalanceAccount.count({ where: { user: { organizationId: otherOrg } } });
    expect(accounts).toBe(0);
  });

  it('révocation versionnée : un mot de passe changé dans l’autre environnement coupe la session', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-erin-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW }, host!.client);
    if (subject.kind !== 'created') throw new Error('sujet de test non créé');
    const user = await makeDevUser(orgDev, email, subject.subject.id);

    const login = await loginWithPassword(email, PW);
    expect(login.ok).toBe(true);
    // La session ouverte par la vraie connexion porte la version courante du sujet ;
    // le cookie courant est le jeton brut écrit par createSession.
    const opened = await db.session.findFirst({ where: { userId: user.id } });
    expect(opened?.subjectVersion).toBe(1);
    expect(jar.token).toBeDefined();

    // Le mot de passe est réinitialisé sur l'HÔTE (autre environnement).
    const bumped = await setPasswordSubject(subject.subject.id, { password: 'Nouveau!Pass-2026' }, host!.client);
    expect(bumped?.version).toBe(2);
    invalidateRevocationCache();

    const seen = await getSessionUser();
    expect(seen).toBeNull();
    expect(await db.session.count({ where: { userId: user.id } })).toBe(0);
  });

  it('session ouverte sans version : aucun contournement possible', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-legacy-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW }, host!.client);
    if (subject.kind !== 'created') throw new Error('sujet de test non créé');
    const user = await makeDevUser(orgDev, email, subject.subject.id);
    jar.token = await openSession(user.id, null);
    expect(await getSessionUser()).toBeNull();
  });

  it('panne de l’autorité : échec fermé, sans repli local ni compteur de connexion', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-panne-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW }, host!.client);
    if (subject.kind !== 'created') throw new Error('sujet de test non créé');
    await makeDevUser(orgDev, email, subject.subject.id);
    // Compte local au même identifiant, avec empreinte : le repli devrait être refusé.
    const localTwin = await db.user.create({
      data: {
        organizationId: orgDev,
        email: `${RUN}-jumeau-${seq}@corp.fr`,
        firstName: 'Jean', lastName: 'Dupont', status: 'ACTIVE',
        passwordHash: await hashPassword(PW), identitySource: 'local',
      },
    });

    transport?.offline();
    try {
      const down = await loginWithPassword(email, PW);
      expect(down.ok).toBe(false);
      if (!down.ok) expect(down.error).toMatch(/indisponible/i);

      const noFallback = await loginWithPassword(localTwin.email, PW);
      expect(noFallback.ok).toBe(false);
    } finally {
      transport?.online();
    }

    // Après rétablissement, le bon mot de passe fonctionne : la panne n'a pas
    // verrouillé le compte (aucun échec imputé à la personne).
    const recovered = await loginWithPassword(email, PW);
    expect(recovered.ok).toBe(true);
  });

  it('jeton client erroné : indisponibilité technique, pas « mauvais mot de passe »', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-jeton-perime-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW }, host!.client);
    if (subject.kind !== 'created') throw new Error('sujet de test non créé');
    await makeDevUser(orgDev, email, subject.subject.id);

    restoreEnv?.();
    restoreEnv = useSharedClient('jeton-perime');
    const result = await loginWithPassword(email, PW);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/indisponible/i);

    restoreEnv?.();
    restoreEnv = useSharedClient(READ_TOKEN);
    const ok = await loginWithPassword(email, PW);
    expect(ok.ok).toBe(true);
  });

  it('adresse changée auprès de l’autorité : le nouveau courriel connecte, l’ancien non', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const oldEmail = `${RUN}-ancien-${seq}@corp.fr`;
    const newEmail = `${RUN}-nouveau-${seq}@corp.fr`;
    const subject = await createSubject({ email: oldEmail, password: PW }, host!.client);
    if (subject.kind !== 'created') throw new Error('sujet de test non créé');
    const user = await makeDevUser(orgDev, oldEmail, subject.subject.id);

    const renamed = await setEmailSubject(subject.subject.id, newEmail, host!.client);
    expect(renamed.kind).toBe('updated');
    await db.user.update({ where: { id: user.id }, data: { email: newEmail } });

    const withNew = await loginWithPassword(newEmail, PW);
    expect(withNew.ok).toBe(true);
    const withOld = await loginWithPassword(oldEmail, PW);
    expect(withOld.ok).toBe(false);
  });

  it('sujet désactivé sur l’hôte : connexion refusée et sessions coupées', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-desactive-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW }, host!.client);
    if (subject.kind !== 'created') throw new Error('sujet de test non créé');
    const user = await makeDevUser(orgDev, email, subject.subject.id);
    jar.token = await openSession(user.id, 1);
    expect(await getSessionUser()).not.toBeNull();

    await setStatusSubject(subject.subject.id, 'DISABLED', host!.client);
    invalidateRevocationCache();
    expect(await getSessionUser()).toBeNull();
    expect(await db.session.count({ where: { userId: user.id } })).toBe(0);
  });

  it('client injoignable pour la révocation : échec fermé après la grâce', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-reseau-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW }, host!.client);
    if (subject.kind !== 'created') throw new Error('sujet de test non créé');
    const user = await makeDevUser(orgDev, email, subject.subject.id);
    jar.token = await openSession(user.id, 1);
    expect(await getSessionUser()).not.toBeNull();

    transport?.offline();
    invalidateRevocationCache();
    expect(await getSessionUser()).toBeNull();
    transport?.online();
  });

  it('authenticate renvoie une version ; une mutation inconnue du magasin est refusée', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-version-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW }, host!.client);
    if (subject.kind !== 'created') throw new Error('sujet de test non créé');
    const ok = await post('/authenticate', { login: email, password: PW }, READ_TOKEN);
    expect(ok.status).toBe(200);
    expect((await ok.json()).version).toBe(1);

    const missing = await post('/identities/get-status', { subjectId: 'inexistant' }, READ_TOKEN);
    expect(missing.status).toBe(404);
    await expect(getIdentityAuthority().state('inexistant')).resolves.toBeNull();
  });

  it('changement par preuve : refusé au jeton de lecture, sans réactivation du sujet désactivé', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-preuve-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW }, host!.client);
    if (subject.kind !== 'created') throw new Error('sujet de test non créé');
    await setStatusSubject(subject.subject.id, 'DISABLED', host!.client);
    const before = await host!.client.identitySubject.findUnique({ where: { id: subject.subject.id } });

    // Le jeton détenu par DEV ne peut pas écrire le magasin, même avec preuve.
    const refused = await post('/identities/change-password', {
      subjectId: subject.subject.id,
      currentPassword: PW,
      newPassword: 'Nouveau!Pass-2026',
    }, READ_TOKEN);
    expect(refused.status).toBe(403);
    const untouched = await host!.client.identitySubject.findUnique({ where: { id: subject.subject.id } });
    expect(untouched?.passwordHash).toBe(before?.passwordHash);
    expect(untouched?.version).toBe(before?.version);

    // Même l'hôte ne réactive pas un sujet désactivé par un changement de mot de passe.
    const disabled = await post('/identities/change-password', {
      subjectId: subject.subject.id,
      currentPassword: PW,
      newPassword: 'Nouveau!Pass-2026',
    }, HOST_TOKEN);
    expect(disabled.status).toBe(401);
    const stored = await host!.client.identitySubject.findUnique({ where: { id: subject.subject.id } });
    expect(stored?.status).toBe('DISABLED');
    expect(stored?.passwordHash).toBe(before?.passwordHash);
  });

  it('changement de mot de passe par preuve sur l’hôte, sujet actif : version incrémentée', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-preuve-ok-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW }, host!.client);
    if (subject.kind !== 'created') throw new Error('sujet de test non créé');

    // Jeton de lecture : aucune écriture, même avec le bon mot de passe courant.
    const forbidden = await post('/identities/change-password', {
      subjectId: subject.subject.id, currentPassword: PW, newPassword: 'Nouveau!Pass-2026',
    }, READ_TOKEN);
    expect(forbidden.status).toBe(403);
    expect((await host!.client.identitySubject.findUniqueOrThrow({ where: { id: subject.subject.id } })).version).toBe(1);

    // Jeton d'hôte : la preuve reste exigée.
    const wrong = await post('/identities/change-password', {
      subjectId: subject.subject.id, currentPassword: 'mauvais', newPassword: 'Nouveau!Pass-2026',
    }, HOST_TOKEN);
    expect(wrong.status).toBe(401);
    expect((await host!.client.identitySubject.findUniqueOrThrow({ where: { id: subject.subject.id } })).version).toBe(1);

    const changed = await post('/identities/change-password', {
      subjectId: subject.subject.id, currentPassword: PW, newPassword: 'Nouveau!Pass-2026',
    }, HOST_TOKEN);
    expect(changed.status).toBe(200);
    expect((await changed.json()).version).toBe(2);
    const login = await post('/authenticate', { login: email, password: 'Nouveau!Pass-2026' }, READ_TOKEN);
    expect(login.status).toBe(200);
  });

  it('deux changements simultanés : un seul réussit, l’autre tombe en preuve invalide', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const email = `${RUN}-preuve-race-${seq}@corp.fr`;
    const subject = await createSubject({ email, password: PW }, host!.client);
    if (subject.kind !== 'created') throw new Error('sujet de test non créé');

    const results = await Promise.all([
      post('/identities/change-password', {
        subjectId: subject.subject.id, currentPassword: PW, newPassword: 'Premier!Pass-2026',
      }, HOST_TOKEN),
      post('/identities/change-password', {
        subjectId: subject.subject.id, currentPassword: PW, newPassword: 'Second!Pass-2026',
      }, HOST_TOKEN),
    ]);

    const statuses = results.map((response) => response.status).sort();
    // Un seul changement est accepté avec l'ancien mot de passe : le second, dont
    // la preuve porte sur une empreinte périmée, est refusé (pas de faux succès).
    expect(statuses).toEqual([200, 401]);
    const winner = results.find((response) => response.status === 200)!;
    const winnerBody = await winner.json();
    expect(winnerBody.version).toBe(2);
    const stored = await host!.client.identitySubject.findUniqueOrThrow({ where: { id: subject.subject.id } });
    expect(stored.version).toBe(2);
    // Le mot de passe retenu est celui du gagnant, et l'ancien ne connecte plus.
    expect((await post('/authenticate', { login: email, password: PW }, READ_TOKEN)).status).toBe(401);
    const accepted = winnerBody.version;
    expect(accepted).toBe(stored.version);
  });

  it('IdentityUnavailableError sur panne réseau du client (aucun faux « identifiants »)', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    transport?.offline();
    await expect(getIdentityAuthority().authenticate('quelquun@corp.fr', PW))
      .rejects.toBeInstanceOf(IdentityUnavailableError);
    transport?.online();
  });

  it('revue indépendante : une version de session supérieure à celle du sujet est refusée', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const email = `${RUN}-future-${seq}@corp.fr`;
    const created = await createSubject({ email, password: PW }, host.client);
    if (created.kind !== 'created') throw new Error('fixture conflict');
    const user = await makeDevUser(orgDev, email, created.subject.id);
    jar.token = await openSession(user.id, 2_147_483_647);
    await setPasswordSubject(created.subject.id, { password: 'Changed!Password-2026' }, host.client);
    invalidateRevocationCache();
    expect(await getSessionUser()).toBeNull();
  });

  it('revue indépendante : le jeton DEV ne change pas un mot de passe PROD même avec preuve', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const email = `${RUN}-readonly-${seq}@corp.fr`;
    const created = await createSubject({ email, password: PW }, host.client);
    if (created.kind !== 'created') throw new Error('fixture conflict');
    const response = await post('/identities/change-password', {
      subjectId: created.subject.id, currentPassword: PW, newPassword: 'Changed!Password-2026',
    }, READ_TOKEN);
    expect(response.status).toBe(403);
  });

  it('revue indépendante : conserver le courriel permet une modification métier locale DEV', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const email = `${RUN}-unchanged-${seq}@corp.fr`;
    const created = await createSubject({ email, password: PW }, host.client);
    if (created.kind !== 'created') throw new Error('fixture conflict');
    const user = await makeDevUser(orgDev, email, created.subject.id);
    await expect(db.$transaction((tx) => changeAccountEmail({
      userId: user.id, organizationId: orgDev, email, tx,
    }))).resolves.toEqual({ shared: true });
  });


  it('revue 2 : aucun rattachement d’un compte désactivé après la lecture de session', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const email = `${RUN}-disabled-link-${seq}@corp.fr`;
    await createSubject({ email, password: PW }, host.client);
    const user = await makeDevUser(orgDev, email, null);
    await db.user.update({ where: { id: user.id }, data: { status: 'DISABLED' } });
    const result = await linkAccountByAuthorityProof({ userId: user.id, organizationId: orgDev, login: email, password: PW });
    expect(result.ok).toBe(false);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).identitySubjectId).toBeNull();
  });

  it('revue 2 : aucun rattachement privilégié par rôle ADMIN sans drapeau super-admin', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const email = `${RUN}-admin-link-${seq}@corp.fr`;
    await createSubject({ email, password: PW }, host.client);
    const user = await makeDevUser(orgDev, email, null);
    await db.user.update({ where: { id: user.id }, data: { role: 'ADMIN', isSuperAdmin: false } });
    const result = await linkAccountByAuthorityProof({ userId: user.id, organizationId: orgDev, login: email, password: PW });
    expect(result.ok).toBe(false);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).identitySubjectId).toBeNull();
  });

  it('revue 2 : privilège accordé par rôle ACL ou surcharge individuelle, sans drapeau ni rôle', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const email = `${RUN}-acl-link-${seq}@corp.fr`;
    await createSubject({ email, password: PW }, host.client);
    const user = await makeDevUser(orgDev, email, null);

    // Droits d'administration accordés par un rôle ACL : le compte n'est ni ADMIN
    // ni super-administrateur, mais il peut administrer les comptes.
    const role = await db.aclRole.create({
      data: { organizationId: orgDev, name: `Admin ACL ${seq}`, kind: 'APP', level: 1, permissions: ['user.manage'] },
    });
    await db.userAclRole.create({ data: { userId: user.id, roleId: role.id } });
    expect(await linkAccountByAuthorityProof({ userId: user.id, organizationId: orgDev, login: email, password: PW }))
      .toMatchObject({ ok: false, reason: 'privileged' });
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).identitySubjectId).toBeNull();

    // Retrait du rôle : le rattachement redevient possible (droits relus à frais).
    await db.userAclRole.deleteMany({ where: { userId: user.id } });
    expect((await linkAccountByAuthorityProof({ userId: user.id, organizationId: orgDev, login: email, password: PW })).ok).toBe(true);

    // Surcharge individuelle accordant un droit d'administration : refusée aussi.
    const overridden = await makeDevUser(orgDev, `${RUN}-override-link-${seq}@corp.fr`, null);
    const overriddenSubject = await createSubject({ email: overridden.email, password: PW }, host.client);
    expect(overriddenSubject.kind).toBe('created');
    await db.userPermissionOverride.create({
      data: { userId: overridden.id, permission: 'role.manage', effect: 'ALLOW' },
    });
    expect(await linkAccountByAuthorityProof({ userId: overridden.id, organizationId: orgDev, login: overridden.email, password: PW }))
      .toMatchObject({ ok: false, reason: 'privileged' });
    expect((await db.user.findUniqueOrThrow({ where: { id: overridden.id } })).identitySubjectId).toBeNull();
  });

  it('revue 2 : sujet désactivé sur l’hôte pendant le rattachement — jamais rattaché à un sujet mort', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const email = `${RUN}-subject-race-${seq}@corp.fr`;
    const created = await createSubject({ email, password: PW }, host.client);
    if (created.kind !== 'created') throw new Error('sujet non créé');
    const user = await makeDevUser(orgDev, email, null);

    // Désactivation de l'identité côté hôte en parallèle de la demande de rattachement.
    const [result] = await Promise.all([
      linkAccountByAuthorityProof({ userId: user.id, organizationId: orgDev, login: email, password: PW }),
      host.client.identitySubject.update({ where: { id: created.subject.id }, data: { status: 'DISABLED' } }),
    ]);
    const reloaded = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    if (reloaded.identitySubjectId) {
      // Un compte n'est jamais adossé à un sujet DELETED ; s'il est rattaché, le
      // sujet était encore actif au moment de l'écriture sous verrou.
      const subject = await host.client.identitySubject.findUniqueOrThrow({ where: { id: reloaded.identitySubjectId } });
      expect(subject.status).not.toBe('DELETED');
      expect(result.ok).toBe(true);
    } else {
      expect(result.ok).toBe(false);
    }
  });

  // ── Ouverture contrôlée d'une ligne DEV vierge (revue 2, point 6) ──────────
  // Le magasin DEV est VIDE ici : seule la base de l'hôte porte l'identité. Ces
  // cas existent parce qu'une personne sans ligne DEV ne pouvait jamais atteindre
  // le formulaire de rattachement (aucune session) ni se connecter.
  async function hostIdentity(email: string, password = PW) {
    const slug = `${RUN}-origine-${seq}`;
    const hostOrg = await host!.client.organization.create({ data: { name: `Origine ${seq}`, slug } });
    const created = await createSubject({ email, password }, host!.client);
    if (created.kind !== 'created') throw new Error('sujet non créé');
    await host!.client.user.create({
      data: {
        organizationId: hostOrg.id, email, firstName: 'Ada', lastName: 'Lovelace',
        status: 'ACTIVE', identitySubjectId: created.subject.id, identitySource: 'shared',
      },
    });
    // La copie DEV porte la MÊME organisation (même slug) : c'est elle qui est
    // désignée par la configuration serveur comme accueil des ouvertures.
    const devOrg = await db.organization.create({ data: { name: `Accueil ${seq}`, slug } });
    return { slug, subjectId: created.subject.id, devOrgId: devOrg.id };
  }

  it('revue 2 : sans ligne DEV, la connexion est refusée tant que l’ouverture n’est pas configurée', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const email = `${RUN}-selfoff-${seq}@corp.fr`;
    await hostIdentity(email);
    delete process.env.TEMPO_DEV_SELF_PROVISION_ORG;

    const login = await loginWithPassword(email, PW);
    expect(login.ok).toBe(false);
    if (!login.ok) expect(login.error).toMatch(/aucun compte/i);
    expect(await db.user.count({ where: { email } })).toBe(0);
  });

  it('revue 2 : ouverture d’une ligne DEV vierge après preuve auprès de l’hôte, avec session versionnée', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const email = `${RUN}-selfopen-${seq}@corp.fr`;
    const { slug } = await hostIdentity(email);
    process.env.TEMPO_DEV_SELF_PROVISION_ORG = slug;

    const login = await loginWithPassword(email, PW);
    expect(login.ok).toBe(true);
    if (!login.ok) return;

    const created = await db.user.findUniqueOrThrow({ where: { id: login.user.id } });
    expect(created.identitySource).toBe('shared');
    expect(created.passwordHash).toBeNull();
    expect(created.role).toBe('EMPLOYEE');
    expect(created.isSuperAdmin).toBe(false);
    // Aucun droit hérité, aucune donnée métier recopiée de l'autre environnement.
    expect(await db.userAclRole.count({ where: { userId: created.id } })).toBe(0);
    expect(await db.userPermissionOverride.count({ where: { userId: created.id } })).toBe(0);
    expect(await db.leaveBalanceAccount.count({ where: { userId: created.id } })).toBe(0);
    expect(await db.teamMembership.count({ where: { userId: created.id } })).toBe(0);

    // La session porte la version de l'autorité : la requête SUIVANTE n'est pas
    // supprimée par le contrôle de révocation.
    const session = await db.session.findFirst({ where: { userId: created.id }, orderBy: { createdAt: 'desc' } });
    expect(session?.subjectVersion).not.toBeNull();
    await expect(getSessionUser()).resolves.toMatchObject({ id: created.id });
  });

  it('revue 2 : l’organisation est celle du serveur, jamais celle du navigateur', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const email = `${RUN}-selforg-${seq}@corp.fr`;
    const { slug } = await hostIdentity(email);
    // Le serveur désigne une organisation inexistante : refus en échec fermé.
    process.env.TEMPO_DEV_SELF_PROVISION_ORG = `${slug}-inexistante`;
    expect(await provisionDevAccountFromAuthority({ login: email, password: PW }))
      .toMatchObject({ ok: false, reason: 'not_configured' });
    expect(await db.user.count({ where: { email } })).toBe(0);

    // Le serveur désigne une AUTRE organisation existante que celle d'origine :
    // l'ouverture est refusée, aucune identité étrangère n'est accueillie.
    process.env.TEMPO_DEV_SELF_PROVISION_ORG = orgDev;
    expect(await provisionDevAccountFromAuthority({ login: email, password: PW }))
      .toMatchObject({ ok: false, reason: 'origin_mismatch' });
    expect(await db.user.count({ where: { email } })).toBe(0);

    // Identité dont l'hôte ne peut pas déclarer l'origine : refus aussi.
    const orphanEmail = `${RUN}-selforphan-${seq}@corp.fr`;
    const orphan = await createSubject({ email: orphanEmail, password: PW }, host!.client);
    if (orphan.kind !== 'created') throw new Error('sujet non créé');
    process.env.TEMPO_DEV_SELF_PROVISION_ORG = slug;
    expect(await provisionDevAccountFromAuthority({ login: orphanEmail, password: PW }))
      .toMatchObject({ ok: false, reason: 'origin_mismatch' });
    expect(await db.user.count({ where: { email: orphanEmail } })).toBe(0);
  });

  it('revue 2 : une fiche existant déjà sous cette adresse ne donne jamais ses droits', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const email = `${RUN}-selfclash-${seq}@corp.fr`;
    const { slug } = await hostIdentity(email);
    process.env.TEMPO_DEV_SELF_PROVISION_ORG = slug;

    // Fiche DEV préexistante, sans rattachement, mais avec des droits locaux.
    const existing = await makeDevUser(orgDev, email, null);
    await db.user.update({ where: { id: existing.id }, data: { isSuperAdmin: true } });

    expect(await provisionDevAccountFromAuthority({ login: email, password: PW }))
      .toMatchObject({ ok: false, reason: 'email_taken' });
    const untouched = await db.user.findUniqueOrThrow({ where: { id: existing.id } });
    expect(untouched.identitySubjectId).toBeNull();
    expect(untouched.identitySource).toBe('local');
    // Mauvais mot de passe : aucune ouverture non plus.
    expect(await provisionDevAccountFromAuthority({ login: email, password: 'Mauvais!MotDePasse' }))
      .toMatchObject({ ok: false, reason: 'invalid_credentials' });
  });

  it('revue 2 : après rattachement sur preuve, la session est renouvelée à la version de l’autorité', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const email = `${RUN}-selfsession-${seq}@corp.fr`;
    const { slug } = await hostIdentity(email);
    process.env.TEMPO_DEV_SELF_PROVISION_ORG = slug;
    const user = await makeDevUser(orgDev, email, null);
    await db.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(PW) } });

    // Session ouverte en mode local : sans version du sujet.
    const staleToken = await openSession(user.id, null);
    jar.token = staleToken;
    const linked = await linkAccountByAuthorityProof({ userId: user.id, organizationId: orgDev, login: email, password: PW });
    expect(linked.ok).toBe(true);

    // Sans renouvellement, la session sans version est supprimée à la requête
    // suivante : c'est précisément le défaut signalé.
    await expect(getSessionUser()).resolves.toBeNull();

    if (!linked.ok) throw new Error('rattachement de fixture refusé');
    await renewSessionForSubject(user.id, linked.subjectVersion);
    const renewed = await db.session.findFirst({ where: { userId: user.id }, orderBy: { createdAt: 'desc' } });
    expect(renewed?.subjectVersion).toBe(linked.subjectVersion);
    // Les autres sessions locales du compte sont révoquées.
    expect(await db.session.count({ where: { userId: user.id } })).toBe(1);
    await expect(getSessionUser()).resolves.toMatchObject({ id: user.id });
  });

  function linkForm(login: string, password = PW): FormData {
    const form = new FormData();
    form.set('login', login);
    form.set('password', password);
    return form;
  }

  // Les réponses restent celles du transport réel. Le wrapper ne fait qu'insérer
  // une mutation hôte à une frontière précise, sans nouveau port ni temporisation.
  for (const alreadyLinked of [false, true]) {
    it(`revue équipe : preuve révoquée avant liaison refusée (déjà lié : ${alreadyLinked})`, async ({ skip }) => {
      if (unavailable || !host) { skip(NO_CREATEDB); return; }
      const email = `${RUN}-proof-revoked-${seq}@corp.fr`;
      const { subjectId, devOrgId } = await hostIdentity(email);
      const user = await makeDevUser(devOrgId, email, alreadyLinked ? subjectId : null);
      const upstream = globalThis.fetch;
      let reset = false;
      globalThis.fetch = async (input, init) => {
        const response = await upstream(input, init);
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (!reset && new URL(raw).pathname.endsWith('/authenticate')) {
          reset = true;
          await setPasswordSubject(subjectId, { password: 'Nouveau!Secret-2026' }, host!.client);
        }
        return response;
      };
      try {
        const result = await linkAccountByAuthorityProof({ userId: user.id, organizationId: devOrgId, login: email, password: PW });
        expect(result).toMatchObject({ ok: false, reason: 'invalid_credentials' });
        const unchanged = await db.user.findUniqueOrThrow({ where: { id: user.id } });
        expect(unchanged.identitySubjectId).toBe(alreadyLinked ? subjectId : null);
        expect(await db.session.count({ where: { userId: user.id } })).toBe(0);
      } finally {
        globalThis.fetch = upstream;
      }
    });
  }

  it('revue équipe : action réelle, reset après recontrôle ne promeut jamais la version de session', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const email = `${RUN}-proof-action-${seq}@corp.fr`;
    const { subjectId, devOrgId } = await hostIdentity(email);
    const user = await makeDevUser(devOrgId, email, subjectId);
    jar.token = await openSession(user.id, 1);
    const proofVersion = (await host.client.identitySubject.findUniqueOrThrow({ where: { id: subjectId } })).version;
    const upstream = globalThis.fetch;
    let reset = false;
    let statusReads = 0;
    globalThis.fetch = async (input, init) => {
      const response = await upstream(input, init);
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(raw).pathname.endsWith('/identities/get-status')) statusReads++;
      if (!reset && statusReads === 2) {
        reset = true;
        // La réponse de recontrôle porte N ; le reset hôte survient après sa
        // production. La session ne doit jamais adopter ensuite N+1 sans preuve.
        await setPasswordSubject(subjectId, { password: 'Autre!Secret-2026' }, host!.client);
      }
      return response;
    };
    try {
      expect(await linkPrincipalIdentityAction({}, linkForm(email))).toEqual({ ok: true });
      const session = await db.session.findFirstOrThrow({ where: { userId: user.id } });
      expect(session.subjectVersion).toBe(proofVersion);
      expect(await db.session.count({ where: { userId: user.id } })).toBe(1);
      invalidateRevocationCache();
      expect(await getSessionUser()).toBeNull();
    } finally {
      globalThis.fetch = upstream;
    }
  });

  it('revue équipe : panne au second authenticate retourne une erreur contrôlée du login', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const email = `${RUN}-second-auth-outage-${seq}@corp.fr`;
    const { slug } = await hostIdentity(email);
    process.env.TEMPO_DEV_SELF_PROVISION_ORG = slug;
    const upstream = globalThis.fetch;
    let interrupted = false;
    globalThis.fetch = async (input, init) => {
      const response = await upstream(input, init);
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!interrupted && new URL(raw).pathname.endsWith('/authenticate')) {
        interrupted = true;
        transport?.offline();
      }
      return response;
    };
    try {
      await expect(loginWithPassword(email, PW)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/indisponible/i) });
      expect(await db.user.count({ where: { email } })).toBe(0);
      expect(jar.token).toBeUndefined();
    } finally {
      globalThis.fetch = upstream;
      transport?.online();
    }
    // Une panne technique n'empêche pas la prochaine connexion authentifiée.
    expect((await loginWithPassword(email, PW)).ok).toBe(true);
  });

  for (const stage of ['authenticate', 'get-status'] as const) {
    it(`revue équipe : panne profil au stade ${stage}, erreur contrôlée sans liaison partielle`, async ({ skip }) => {
      if (unavailable || !host) { skip(NO_CREATEDB); return; }
      const email = `${RUN}-profile-outage-${seq}@corp.fr`;
      const { devOrgId, subjectId } = await hostIdentity(email);
      const user = await makeDevUser(devOrgId, email, subjectId);
      jar.token = await openSession(user.id, 1);
      const upstream = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (stage === 'authenticate' && new URL(raw).pathname.endsWith('/authenticate')) transport?.offline();
        const response = await upstream(input, init);
        if (stage === 'get-status' && new URL(raw).pathname.endsWith('/authenticate')) transport?.offline();
        return response;
      };
      try {
        await expect(linkPrincipalIdentityAction({}, linkForm(email))).resolves.toMatchObject({ error: expect.stringMatching(/indisponible/i) });
        expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).identitySubjectId).toBe(subjectId);
        expect(await db.session.count({ where: { userId: user.id, subjectVersion: 1 } })).toBe(1);
      } finally {
        globalThis.fetch = upstream;
        transport?.online();
      }
    });
  }

  it('revue équipe : profil refuse les entrées longues avant tout appel autorité', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const user = await makeDevUser(orgDev, `${RUN}-profile-bounds-${seq}@corp.fr`, null);
    jar.token = await openSession(user.id, null);
    const served = transport!.served();
    expect(await linkPrincipalIdentityAction({}, linkForm('x'.repeat(321)))).toMatchObject({ error: expect.stringMatching(/trop long/i) });
    expect(await linkPrincipalIdentityAction({}, linkForm(user.email, 'x'.repeat(201)))).toMatchObject({ error: expect.stringMatching(/trop long/i) });
    process.env.TEMPO_DEV_SELF_PROVISION_ORG = orgDev;
    expect(await provisionDevAccountFromAuthority({ login: user.email, password: 'x'.repeat(201) }))
      .toMatchObject({ ok: false, reason: 'invalid_credentials' });
    expect(await linkAccountByAuthorityProof({ userId: user.id, organizationId: orgDev, login: 'x'.repeat(321), password: PW }))
      .toMatchObject({ ok: false, reason: 'invalid_credentials' });
    expect(transport!.served()).toBe(served);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).identitySubjectId).toBeNull();
  });

  it('revue équipe : rôle historique ADMIN refusé même avec ACL configurées sans affectation', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const email = `${RUN}-legacy-admin-acl-${seq}@corp.fr`;
    const { devOrgId } = await hostIdentity(email);
    const user = await makeDevUser(devOrgId, email, null);
    await db.user.update({ where: { id: user.id }, data: { role: 'ADMIN', isSuperAdmin: false } });
    await db.aclRole.create({ data: { organizationId: devOrgId, name: `Profil ${seq}`, kind: 'APP', level: 1, permissions: ['request.view.self'] } });
    expect(await linkAccountByAuthorityProof({ userId: user.id, organizationId: devOrgId, login: email, password: PW }))
      .toMatchObject({ ok: false, reason: 'privileged' });
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).identitySubjectId).toBeNull();
  });

  for (const permission of ['request.approve.any', 'request.cancel.any', 'request.view.all', 'calendar.event.manage.all']) {
    it(`revue équipe : droit global frais ${permission} refuse le rattachement`, async ({ skip }) => {
      if (unavailable || !host) { skip(NO_CREATEDB); return; }
      const email = `${RUN}-global-${seq}@corp.fr`;
      await createSubject({ email, password: PW }, host.client);
      const user = await makeDevUser(orgDev, email, null);
      await db.userPermissionOverride.create({ data: { userId: user.id, permission, effect: 'ALLOW' } });
      expect(await linkAccountByAuthorityProof({ userId: user.id, organizationId: orgDev, login: email, password: PW }))
        .toMatchObject({ ok: false, reason: 'privileged' });
      expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).identitySubjectId).toBeNull();
    });
  }

  it('bascule partagée : une ancienne session locale ordinaire est révoquée même sans identité liée', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const user = await makeDevUser(orgDev, `${RUN}-stale-local-${seq}@corp.fr`, null);
    jar.token = await openSession(user.id, null);
    transport?.offline();
    expect(await getSessionUser()).toBeNull();
    expect(await db.session.count({ where: { userId: user.id } })).toBe(0);
  });

  it('exception de session admin local : DEV, identifiant, tenant et privilège doivent tous correspondre', async ({ skip }) => {
    if (unavailable || !host) { skip(NO_CREATEDB); return; }
    const keys = ['TEMPO_ENV', 'TEMPO_DEV_ADMIN_LOGIN', 'TEMPO_DEV_ADMIN_ORG'] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const handle = `${RUN}-dedicated-${seq}`;
    const user = await makeDevUser(orgDev, handle, null);
    await db.user.update({ where: { id: user.id }, data: { identitySource: 'dev-local', isSuperAdmin: true, passwordHash: await hashPassword(PW) } });
    process.env.TEMPO_ENV = 'dev'; process.env.TEMPO_DEV_ADMIN_LOGIN = handle; process.env.TEMPO_DEV_ADMIN_ORG = orgDev;
    try {
      transport?.offline();
      jar.token = await openSession(user.id, null);
      expect(await getSessionUser()).toMatchObject({ id: user.id });
      process.env.TEMPO_DEV_ADMIN_ORG = 'wrong-organization';
      expect(await getSessionUser()).toBeNull();
      process.env.TEMPO_DEV_ADMIN_ORG = orgDev; process.env.TEMPO_ENV = 'prod';
      jar.token = await openSession(user.id, null); expect(await getSessionUser()).toBeNull();
      process.env.TEMPO_ENV = 'dev'; process.env.TEMPO_DEV_ADMIN_LOGIN = 'wrong-handle';
      jar.token = await openSession(user.id, null); expect(await getSessionUser()).toBeNull();
      process.env.TEMPO_DEV_ADMIN_LOGIN = handle;
      await db.user.update({ where: { id: user.id }, data: { isSuperAdmin: false } });
      jar.token = await openSession(user.id, null); expect(await getSessionUser()).toBeNull();
    } finally {
      for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    }
  });

});
