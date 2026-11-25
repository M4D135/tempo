// Première installation : porte posée par l'exploitant, création de
// l'organisation et de son premier administrateur, fermeture définitive.
// L'assistant exige une base VIERGE : une base entière est créée, migrée puis
// détruite pour ce test seulement.
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashSetupCode } from '@/server/domain/first-run-setup';
import { canCreateDatabase, NO_CREATEDB } from '../helpers/disposable-database';

const base = process.env.DATABASE_URL;
const name = `tempo_firstrun_${Date.now()}_test`;
const CODE = 'ABCD-EFGH';
// Seize symboles : le format des installations antérieures, toujours accepté.
const OTHER_CODE = 'TUVW-XYZ2-3456-789A';

const input = (overrides: Record<string, string> = {}) => ({
  code: CODE,
  organizationName: 'Atelier Dupont',
  schoolHolidaysZone: 'B',
  firstName: 'Camille',
  lastName: 'Martin',
  email: 'camille.martin@atelier.test',
  password: 'un-mot-de-passe-solide',
  passwordConfirmation: 'un-mot-de-passe-solide',
  ...overrides,
});

describe.skipIf(!base)('première installation', () => {
  let admin: pg.Client;
  let unavailable = false;
  let service: typeof import('@/server/services/first-run-setup');
  let db: typeof import('@/server/db').db;
  const previousUrl = process.env.DATABASE_URL;
  const previousIdentity = process.env.TEMPO_IDENTITY_AUTHORITY;

  beforeAll(async () => {
    const target = new URL(base!);
    admin = new pg.Client({ host: target.hostname, port: Number(target.port), user: decodeURIComponent(target.username), password: decodeURIComponent(target.password), database: 'postgres' });
    await admin.connect();
    if (!(await canCreateDatabase(admin))) { unavailable = true; return; }
    await admin.query(`CREATE DATABASE "${name}"`);
    target.pathname = `/${name}`;
    const url = target.toString();
    execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], { env: { ...process.env, DATABASE_URL: url }, stdio: 'ignore' });
    // Le client partagé est paresseux : il s'ouvre sur CETTE base, vierge, parce
    // qu'aucun module ne l'a encore utilisé dans ce fichier.
    process.env.DATABASE_URL = url;
    process.env.TEMPO_IDENTITY_AUTHORITY = 'local';
    service = await import('@/server/services/first-run-setup');
    db = (await import('@/server/db')).db;
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect();
    process.env.DATABASE_URL = previousUrl;
    if (previousIdentity === undefined) delete process.env.TEMPO_IDENTITY_AUTHORITY;
    else process.env.TEMPO_IDENTITY_AUTHORITY = previousIdentity;
    if (admin) {
      if (!unavailable) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    }
  });

  it('n’existe pas tant que l’exploitant n’a pas posé la porte', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    expect(await service.getFirstRunState()).toBe('absent');
    expect(await service.isFirstRunPending()).toBe(false);
    expect(await service.verifyFirstRunCode(CODE)).toBe(false);
    expect(await service.completeFirstRunSetup(input())).toEqual({ ok: false, reason: 'closed' });
    expect(await db.organization.count()).toBe(0);
  });

  it('refuse une empreinte ou un identifiant d’organisation mal formés', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    await expect(service.armFirstRunSetup({ codeHash: 'pas-une-empreinte', organizationSlug: 'tempo' })).rejects.toThrow('Empreinte');
    await expect(service.armFirstRunSetup({ codeHash: hashSetupCode(CODE), organizationSlug: 'Tempo Lan' })).rejects.toThrow('Identifiant');
    expect(await service.getFirstRunState()).toBe('absent');
  });

  it('pose la porte une fois, la reconnaît, et remplace un code perdu', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    expect(await service.armFirstRunSetup({ codeHash: hashSetupCode(OTHER_CODE), organizationSlug: 'tempo' })).toBe('armed');
    expect(await service.armFirstRunSetup({ codeHash: hashSetupCode(OTHER_CODE), organizationSlug: 'tempo' })).toBe('already-armed');
    expect(await service.getFirstRunState()).toBe('pending');
    expect(await service.verifyFirstRunCode(OTHER_CODE)).toBe(true);
    // L'exploitant régénère son code : l'ancien n'ouvre plus rien.
    expect(await service.armFirstRunSetup({ codeHash: hashSetupCode(CODE), organizationSlug: 'tempo' })).toBe('rearmed');
    expect(await service.verifyFirstRunCode(OTHER_CODE)).toBe(false);
    expect(await service.verifyFirstRunCode(CODE)).toBe(true);
    expect(await service.verifyFirstRunCode('abcd efgh')).toBe(true);
    // Un code plus long qui commence de la même façon n'est pas ce code.
    expect(await service.verifyFirstRunCode('abcd efgh jkmn pqrs')).toBe(false);
    // Seule l'empreinte est en base, jamais le code.
    const stored = await db.firstRunSetup.findUniqueOrThrow({ where: { id: 'instance' } });
    expect(stored.codeHash).toBe(hashSetupCode(CODE));
    expect(JSON.stringify(stored)).not.toContain('ABCD');
  });

  it('refuse un mauvais code sans rien créer', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    expect(await service.completeFirstRunSetup(input({ code: OTHER_CODE }))).toEqual({ ok: false, reason: 'code' });
    expect(await db.organization.count()).toBe(0);
    expect(await db.user.count()).toBe(0);
    expect(await service.getFirstRunState()).toBe('pending');
  });

  it('ne crée qu’une organisation quand deux personnes valident en même temps', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const outcomes = await Promise.all([
      service.completeFirstRunSetup(input()),
      service.completeFirstRunSetup(input({ email: 'autre.personne@atelier.test', organizationName: 'Autre organisation' })),
    ]);
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes.filter((outcome) => !outcome.ok)).toEqual([{ ok: false, reason: 'closed' }]);
    expect(await db.organization.count()).toBe(1);
    expect(await db.user.count()).toBe(1);
  }, 60_000);

  it('crée l’organisation, sa configuration et un administrateur qui peut se connecter', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    const organization = await db.organization.findFirstOrThrow();
    // L'identifiant vient de l'exploitant, le nom de la personne.
    expect(organization.slug).toBe('tempo');
    expect(['Atelier Dupont', 'Autre organisation']).toContain(organization.name);
    expect(organization).toMatchObject({ locale: 'fr-FR', timezone: 'Europe/Paris', schoolHolidaysZone: 'B' });

    const user = await db.user.findFirstOrThrow({ include: { roleAssignments: { include: { role: true } } } });
    expect(user).toMatchObject({
      organizationId: organization.id,
      role: 'ADMIN',
      status: 'ACTIVE',
      mustChangePassword: false,
      // Comme l'amorçage en ligne de commande : jamais super-administrateur.
      isSuperAdmin: false,
      identitySource: 'local',
    });
    expect(user.siteId).not.toBeNull();
    expect(user.workScheduleId).not.toBeNull();
    expect(user.passwordHash).toMatch(/^\$2/);
    const { verifyPassword } = await import('@/server/auth-password');
    expect(await verifyPassword('un-mot-de-passe-solide', user.passwordHash!)).toBe(true);
    expect(user.roleAssignments.map((link) => link.role.name).length).toBeGreaterThanOrEqual(1);

    // Gabarit officiel du tenant : types de congé, site, horaire, rôles système.
    expect(await db.leaveType.count({ where: { organizationId: organization.id } })).toBeGreaterThan(0);
    expect(await db.site.count({ where: { organizationId: organization.id } })).toBe(1);
    expect(await db.aclRole.count({ where: { organizationId: organization.id, isSystem: true } })).toBeGreaterThanOrEqual(4);
    const event = await db.auditEvent.findFirstOrThrow({ where: { organizationId: organization.id, action: 'setup.first_run_completed' } });
    expect(event.actorId).toBe(user.id);
    expect(JSON.stringify(event.data)).not.toContain('mot-de-passe');
  });

  it('se ferme définitivement : ni second compte, ni réouverture par l’exploitant', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    expect(await service.getFirstRunState()).toBe('closed');
    expect(await service.isFirstRunPending()).toBe(false);
    expect(await service.verifyFirstRunCode(CODE)).toBe(false);
    expect(await service.completeFirstRunSetup(input({ email: 'intrus@atelier.test' }))).toEqual({ ok: false, reason: 'closed' });
    expect(await service.armFirstRunSetup({ codeHash: hashSetupCode(OTHER_CODE), organizationSlug: 'tempo' })).toBe('already-completed');
    expect(await db.user.count()).toBe(1);
    expect((await db.firstRunSetup.findUniqueOrThrow({ where: { id: 'instance' } })).completedAt).not.toBeNull();
  });

  it('refuse de s’ouvrir sur une base qui contient déjà une organisation', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    // Base en service dont la porte n'a jamais été posée (cas du VPS).
    await db.firstRunSetup.delete({ where: { id: 'instance' } });
    expect(await service.getFirstRunState()).toBe('absent');
    await expect(service.armFirstRunSetup({ codeHash: hashSetupCode(CODE), organizationSlug: 'tempo' })).rejects.toThrow('contient déjà');
    expect(await service.getFirstRunState()).toBe('absent');
  });

  it('la base refuse une seconde ligne et une empreinte mal formée', async ({ skip }) => {
    skip(unavailable, NO_CREATEDB);
    await expect(db.firstRunSetup.create({ data: { id: 'autre', codeHash: hashSetupCode(CODE), organizationSlug: 'tempo' } })).rejects.toThrow();
    await expect(db.firstRunSetup.create({ data: { id: 'instance', codeHash: 'ABCD-EFGH-JKMN-PQRS', organizationSlug: 'tempo' } })).rejects.toThrow();
  });
});
