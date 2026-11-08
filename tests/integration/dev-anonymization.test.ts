// Constat X7, suite : la copie DEV ne garde ni identités, ni mots de passe, ni
// textes libres. Base jetable créée et migrée pour ce test seulement.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { SerializedPrismaPg } from '@/server/prisma-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { anonymizeDevCopy } from '@/server/services/dev-anonymization';
import { canCreateDatabase, NO_CREATEDB } from '../helpers/disposable-database';

const base = process.env.DATABASE_URL;
const name = `tempo_anon_${Date.now()}_test`;

describe.skipIf(!base)('anonymisation de la copie DEV', () => {
  let admin: pg.Client; let client: PrismaClient; let url = ''; let unavailable = false;
  beforeAll(async () => {
    const target = new URL(base!);
    admin = new pg.Client({ host: target.hostname, port: Number(target.port), user: decodeURIComponent(target.username), password: decodeURIComponent(target.password), database: 'postgres' });
    await admin.connect();
    if (!(await canCreateDatabase(admin))) { unavailable = true; return; }
    await admin.query(`CREATE DATABASE "${name}"`);
    target.pathname = `/${name}`; url = target.toString();
    execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env: { ...process.env, DATABASE_URL: url }, stdio: 'ignore' });
    client = new PrismaClient({ adapter: new SerializedPrismaPg({ connectionString: url }) });
  }, 180_000);
  afterAll(async () => {
    await client?.$disconnect();
    if (admin) { if (!unavailable) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); await admin.end(); }
  });

  it('remplace identités, mots de passe et textes libres, garde le compte plateforme', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const organizationId = (await client.organization.create({ data: { name: 'Synthétique', slug: `anon-${randomUUID()}` } })).id;
    const [boss, person] = await Promise.all([
      client.user.create({ data: { organizationId, email: 'plateforme@example.test', firstName: 'Ada', lastName: 'Plateforme', passwordHash: 'hash-prod-1' } }),
      client.user.create({ data: { organizationId, email: 'lea.martin@example.test', firstName: 'Léa', lastName: 'Martin', displayName: 'Léa M.', birthDate: '1990-05-01', avatarImage: 'avatars/lea.png', passwordHash: 'hash-prod-2', mustChangePassword: true } }),
    ]);
    const type = await client.leaveType.create({ data: { organizationId, code: 'CP', label: 'Congés', requiresBalance: false } });
    await client.leaveRequest.create({ data: { organizationId, userId: person.id, leaveTypeId: type.id, startDate: '2030-01-07', endDate: '2030-01-07', startPart: 'FULL', endPart: 'FULL', chargedQuantity: 1, privateReason: 'Rendez-vous médical de Léa', publicComment: null } });
    await client.message.create({ data: { organizationId, senderId: boss.id, recipientId: person.id, subject: 'Pour Léa', body: 'Bonjour Léa Martin' } });

    await client.$transaction((tx) => anonymizeDevCopy(tx, { devPasswordHash: 'hash-dev', keepEmail: 'Plateforme@example.test' }));

    const users = await client.user.findMany({ where: { organizationId }, orderBy: { createdAt: 'asc' } });
    expect(users.find((user) => user.id === boss.id)).toMatchObject({ email: 'plateforme@example.test', firstName: 'Ada', passwordHash: 'hash-dev' });
    expect(users.find((user) => user.id === person.id)).toMatchObject({ email: expect.stringMatching(/^personne-\d+@dev\.tempo\.invalid$/), firstName: 'Personne', displayName: null, birthDate: null, avatarImage: null, passwordHash: 'hash-dev', mustChangePassword: false });
    const request = await client.leaveRequest.findFirstOrThrow({ where: { organizationId } });
    expect(request).toMatchObject({ privateReason: 'Texte anonymisé', publicComment: null });
    expect(await client.message.findFirstOrThrow({ where: { organizationId } })).toMatchObject({ subject: 'Texte anonymisé', body: 'Texte anonymisé' });
  });

  it('refuse une base qui n’est pas une copie de travail', async () => {
    const fake = { $queryRawUnsafe: async () => [{ name: 'tempo_prod' }], $executeRawUnsafe: async () => 0 };
    await expect(anonymizeDevCopy(fake as never, { devPasswordHash: 'x' })).rejects.toThrow('copie de travail');
  });

  it('purge le magasin d’identités, les empreintes de PROD et les sessions copiées', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const run = `anonid-${randomUUID()}`;
    const organizationId = (await client.organization.create({ data: { name: 'Identités', slug: run } })).id;
    const sharedSubject = await client.identitySubject.create({
      data: { email: `${run}-partage@corp.fr`, passwordHash: 'hash-bcrypt-de-PROD', status: 'ACTIVE' },
    });
    const localSubject = await client.identitySubject.create({
      data: { email: `${run}-local@corp.fr`, passwordHash: 'hash-bcrypt-de-PROD-2', status: 'ACTIVE' },
    });
    const shared = await client.user.create({
      data: {
        organizationId, email: `${run}-partage@corp.fr`, firstName: 'Camille', lastName: 'Durand',
        passwordHash: 'hash-bcrypt-de-PROD', identitySubjectId: sharedSubject.id, identitySource: 'shared',
      },
    });
    const local = await client.user.create({
      data: {
        organizationId, email: `${run}-local@corp.fr`, firstName: 'Yanis', lastName: 'Benali',
        passwordHash: 'hash-bcrypt-de-PROD-2', identitySubjectId: localSubject.id, identitySource: 'local',
      },
    });
    // Session ouverte côté PROD : elle ne doit pas survivre au rafraîchissement.
    await client.session.create({
      data: { id: `${run}-session`, userId: shared.id, expiresAt: new Date(Date.now() + 86_400_000), subjectVersion: 1 },
    });

    const result = await client.$transaction((tx) => anonymizeDevCopy(tx, {
      devPasswordHash: 'hash-dev', keepEmail: null,
      devAdminLogin: `${run}-admin`, devAdminSecretHash: 'hash-admin-dedie', organizationId,
    }));
    expect(result.devAdminCreated).toBe(true);
    expect(result.devAdminSkipped).toBeNull();

    // Le magasin d'identités de PROD n'existe plus dans la copie.
    expect(await client.identitySubject.count()).toBe(0);
    // Aucune session copiée ne subsiste.
    expect(await client.session.count({ where: { userId: shared.id } })).toBe(0);

    const sharedRow = await client.user.findUniqueOrThrow({ where: { id: shared.id } });
    const localRow = await client.user.findUniqueOrThrow({ where: { id: local.id } });
    // Le lien opaque est conservé (seul moyen de retrouver la ligne locale après
    // authentification par l'autorité), les données nominatives ont disparu.
    expect(sharedRow.identitySubjectId).toBe(sharedSubject.id);
    expect(sharedRow.identitySource).toBe('shared');
    expect(sharedRow.email).not.toBe(`${run}-partage@corp.fr`);
    expect(sharedRow.email).toMatch(/^personne-\d+@dev\.tempo\.invalid$/);
    // Le secret DEV commun ne s'applique PAS aux comptes partagés : sans cela, un
    // seul mot de passe ouvrirait tous les comptes copiés de PROD.
    expect(sharedRow.passwordHash).toBeNull();
    expect(localRow.passwordHash).toBe('hash-dev');
    // Aucune empreinte de PROD ne traîne dans la copie.
    expect(await client.user.count({ where: { passwordHash: { contains: 'PROD' } } })).toBe(0);

    // Le compte admin local est créé avec son SECRET DÉDIÉ, jamais le mot de passe
    // DEV commun, dans l'organisation explicitement désignée.
    const devAdmin = await client.user.findUniqueOrThrow({ where: { email: `${run}-admin` } });
    expect(devAdmin).toMatchObject({ identitySource: 'dev-local', isSuperAdmin: true, passwordHash: 'hash-admin-dedie' });
    expect(devAdmin.organizationId).toBe(organizationId);
    expect(await client.user.count({ where: { email: `${run}-admin` } })).toBe(1);
  });

  it('admin local de la copie : sans secret dédié, sans organisation, ou identifiant pris, rien n’est créé', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const run = `anonadmin-${randomUUID()}`;
    const organizationId = (await client.organization.create({ data: { name: 'Garde', slug: run } })).id;
    const otherOrg = (await client.organization.create({ data: { name: 'Autre', slug: `${run}-b` } })).id;

    // Aucun secret dédié : le compte admin local n'est pas créé, et le mot de passe
    // DEV commun n'est jamais réemployé comme secret d'administration.
    const noSecret = await client.$transaction((tx) => anonymizeDevCopy(tx, {
      devPasswordHash: 'hash-dev', devAdminLogin: `${run}-admin`, organizationId,
    }));
    expect(noSecret.devAdminCreated).toBe(false);
    expect(noSecret.devAdminSkipped).toMatch(/secret/);
    expect(await client.user.count({ where: { email: `${run}-admin` } })).toBe(0);

    // Secret dédié identique au mot de passe DEV commun : refusé.
    const sameSecret = await client.$transaction((tx) => anonymizeDevCopy(tx, {
      devPasswordHash: 'hash-dev', devAdminLogin: `${run}-admin`, devAdminSecretHash: 'hash-dev', organizationId,
    }));
    expect(sameSecret.devAdminCreated).toBe(false);
    expect(sameSecret.devAdminSkipped).toMatch(/identique/);
    expect(await client.user.count({ where: { email: `${run}-admin` } })).toBe(0);

    // Organisation non désignée : aucune organisation choisie « par défaut » en base.
    const noOrg = await client.$transaction((tx) => anonymizeDevCopy(tx, {
      devPasswordHash: 'hash-dev', devAdminLogin: `${run}-admin-2`, devAdminSecretHash: 'hash-admin-dedie',
    }));
    expect(noOrg.devAdminCreated).toBe(false);
    expect(noOrg.devAdminSkipped).toMatch(/organisation/);
    expect(await client.user.count({ where: { email: `${run}-admin-2` } })).toBe(0);

    // Identifiant déjà porté par un compte ordinaire : JAMAIS promu super-admin.
    const ordinary = await client.user.create({
      data: { organizationId, email: `${run}-occupe`, firstName: 'Ordinaire', lastName: 'Compte', passwordHash: 'hash-dev' },
    });
    const taken = await client.$transaction((tx) => anonymizeDevCopy(tx, {
      devPasswordHash: 'hash-dev', devAdminLogin: `${run}-occupe`, devAdminSecretHash: 'hash-admin-dedie', organizationId,
    }));
    expect(taken.devAdminCreated).toBe(false);
    expect(taken.devAdminSkipped).toMatch(/ordinaire/);
    const stillOrdinary = await client.user.findUniqueOrThrow({ where: { id: ordinary.id } });
    expect(stillOrdinary.isSuperAdmin).toBe(false);
    expect(stillOrdinary.identitySource).toBe('local');

    // Cas témoin : identifiant libre, secret dédié et organisation désignés → créé.
    const created = await client.$transaction((tx) => anonymizeDevCopy(tx, {
      devPasswordHash: 'hash-dev', devAdminLogin: `${run}-admin-3`, devAdminSecretHash: 'hash-admin-dedie', organizationId,
    }));
    expect(created.devAdminCreated).toBe(true);
    expect((await client.user.findUniqueOrThrow({ where: { email: `${run}-admin-3` } })).passwordHash).toBe('hash-admin-dedie');

    // Identifiant porté par une autre organisation : refusé, pas de création.
    const devAdminsBefore = await client.user.count({ where: { identitySource: 'dev-local' } });
    const foreignHolder = await client.user.create({
      data: { organizationId: otherOrg, email: `${run}-admin-4`, firstName: 'Ailleurs', lastName: 'Tenant', passwordHash: 'hash-dev' },
    });
    const foreignTaken = await client.$transaction((tx) => anonymizeDevCopy(tx, {
      devPasswordHash: 'hash-dev', devAdminLogin: `${run}-admin-4`, devAdminSecretHash: 'hash-admin-dedie', organizationId,
    }));
    expect(foreignTaken.devAdminCreated).toBe(false);
    expect(foreignTaken.devAdminSkipped).toMatch(/autre organisation/);
    // Le compte de l'autre organisation n'est pas promu, et aucun compte admin n'a
    // été créé sous cet identifiant.
    const foreignRow = await client.user.findUniqueOrThrow({ where: { id: foreignHolder.id } });
    expect(foreignRow.isSuperAdmin).toBe(false);
    expect(foreignRow.identitySource).toBe('local');
    expect(await client.user.count({ where: { identitySource: 'dev-local' } })).toBe(devAdminsBefore);
  });

  it('deux anonymisations successives : le compte admin local garde son identifiant et son secret dédié', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const run = `anontwice-${randomUUID()}`;
    const organizationId = (await client.organization.create({ data: { name: 'Deux fois', slug: run } })).id;
    const handle = `${run}-admin`;

    const first = await client.$transaction((tx) => anonymizeDevCopy(tx, {
      devPasswordHash: 'hash-dev', devAdminLogin: handle, devAdminSecretHash: 'hash-admin-dedie', organizationId,
    }));
    expect(first.devAdminCreated).toBe(true);
    const adminId = (await client.user.findUniqueOrThrow({ where: { email: handle } })).id;

    // Seconde passe : le masque des courriels vient de frapper cette ligne. Elle doit
    // revenir à l'identifiant littéral, sinon le compte admin devient injoignable.
    const second = await client.$transaction((tx) => anonymizeDevCopy(tx, {
      devPasswordHash: 'hash-dev', devAdminLogin: handle, devAdminSecretHash: 'hash-admin-dedie', organizationId,
    }));
    expect(second.devAdminCreated).toBe(false);
    expect(second.devAdminSkipped).toBeNull();

    const kept = await client.user.findUniqueOrThrow({ where: { id: adminId } });
    expect(kept.email).toBe(handle);
    expect(kept.passwordHash).toBe('hash-admin-dedie');
    expect(kept.identitySource).toBe('dev-local');
    expect(kept.isSuperAdmin).toBe(true);
    expect(kept.status).toBe('ACTIVE');
    // Pas de doublon créé par la seconde passe : un seul compte porte cet identifiant.
    expect(await client.user.count({ where: { email: handle } })).toBe(1);
  });
});
