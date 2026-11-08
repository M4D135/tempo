// Sonde d'exploitation du compte admin local de développement.
//
// FICHIER RÉSERVÉ AU HARNAIS D'INTÉGRATION opt-in (tests/integration/
// linux-deployment-package.test.ts). Il n'est appelé par aucun service de
// l'instance : il lit l'état et, seul cas d'écriture, passe par le SERVICE du
// produit pour changer un mot de passe. Aucune donnée de démonstration n'est
// insérée, aucun solde n'est touché.
//
// Il existe pour que le harnais observe des COMPORTEMENTS (empreinte conservée,
// sessions préservées, absence d'acteur privilégié) plutôt que des chaînes dans
// un script.
//
// Usage (dans le conteneur applicatif, cwd /app) :
//   node --import tsx deploy/linux/bootstrap/probe-dev-admin.ts --mode snapshot
//   node --import tsx deploy/linux/bootstrap/probe-dev-admin.ts --mode seed-session
//   node --import tsx deploy/linux/bootstrap/probe-dev-admin.ts --mode change-password
//
// Les mots de passe viennent de l'ENVIRONNEMENT, jamais des arguments :
// TEMPO_PROBE_NEW_PASSWORD.
import { PrismaClient } from '@/generated/prisma/client';
import { SerializedPrismaPg } from '@/server/prisma-pg';
import { assertEnvironmentDatabase } from '@/server/domain/database-target';
import { assertTestOnlyTarget } from './guard-test-only';
import { changeAccountPasswordWithProof } from '@/server/services/identity-admin';
import { DEV_ADMIN_SOURCE } from '@/server/services/dev-admin';
import { devAdminLogin } from '@/server/identity/config';
import { createHash, randomBytes } from 'node:crypto';

type Mode = 'snapshot' | 'seed-session' | 'change-password';

function fail(message: string): never {
  console.error(`probe-dev-admin: ${message}`);
  process.exit(1);
}

function parseMode(argv: string[]): Mode {
  const index = argv.indexOf('--mode');
  const mode = index >= 0 ? argv[index + 1] : undefined;
  if (mode !== 'snapshot' && mode !== 'seed-session' && mode !== 'change-password') {
    fail('--mode vaut snapshot, seed-session ou change-password.');
  }
  if (argv.filter((arg) => arg === '--mode').length !== 1) fail('--mode doit apparaître une seule fois.');
  return mode;
}

function client(): PrismaClient {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) fail('DATABASE_URL manquant.');
  // Les deux gardes s'additionnent, AVANT toute ouverture de connexion :
  //   - la garde du produit, qui refuse une base hors profil pour l'environnement
  //     déclaré (elle accepte aussi des bases servies légitimes) ;
  //   - la garde de test, qui n'admet que loopback + « _test » + TEMPO_ENV=dev.
  // Une sonde de harnais n'a aucune raison d'atteindre une instance réelle, et
  // encore moins d'y écrire une session.
  assertEnvironmentDatabase(connectionString, process.env.TEMPO_ENV);
  assertTestOnlyTarget(connectionString, process.env.TEMPO_ENV);
  return new PrismaClient({ adapter: new SerializedPrismaPg({ connectionString }) });
}

/** Ligne d'organisation, telle que le bootstrap la crée. */
async function readOrganization(db: PrismaClient, slug: string) {
  return db.organization.findFirst({
    where: { slug },
    select: { id: true, slug: true, name: true },
  });
}

async function snapshot(db: PrismaClient, slug: string) {
  const organization = await readOrganization(db, slug);
  if (!organization) fail(`organisation « ${slug} » absente`);
  const login = devAdminLogin();

  // Les comptes SOFT-DELETENT sont inclus : l'acteur technique d'amorçage est
  // révoqué par suppression douce, et c'est précisément son état après exécution
  // qu'un harnais doit pouvoir observer, pas seulement celui des comptes vivants.
  const users = await db.user.findMany({
    where: { organizationId: organization!.id },
    select: {
      id: true, email: true, role: true, status: true, isSuperAdmin: true,
      identitySource: true, identitySubjectId: true, mustChangePassword: true,
      passwordHash: true, deletedAt: true,
    },
    orderBy: { email: 'asc' },
  });

  const sessions = await db.session.groupBy({
    by: ['userId'],
    where: { user: { organizationId: organization!.id } },
    _count: { _all: true },
  });
  const counts = new Map(sessions.map((row) => [row.userId, row._count._all]));

  // Les empreintes ne sortent jamais : seul un identifiant de comparaison est
  // rendu, pour que le harnais constate qu'elles n'ont pas bougé.
  const fingerprint = (value: string | null) =>
    value ? createHash('sha256').update(value).digest('hex').slice(0, 16) : null;

  console.log(JSON.stringify({
    organization: { id: organization!.id, slug: organization!.slug, name: organization!.name },
    login,
    users: users.map((user) => ({
      id: user.id,
      email: user.email,
      role: user.role,
      status: user.status,
      isSuperAdmin: user.isSuperAdmin,
      identitySource: user.identitySource,
      identitySubjectId: user.identitySubjectId,
      mustChangePassword: user.mustChangePassword,
      deleted: user.deletedAt !== null,
      hash: fingerprint(user.passwordHash),
      sessions: counts.get(user.id) ?? 0,
    })),
    superAdmins: users.filter((user) => user.isSuperAdmin && user.deletedAt === null).map((user) => user.email),
  }));
}

/** Dépose une session pour le compte dédié : artefact d'authentification de
 *  test, pas une donnée métier. Sert à prouver qu'une relance du bootstrap ne
 *  supprime pas les sessions. */
async function seedSession(db: PrismaClient, slug: string) {
  const organization = await readOrganization(db, slug);
  if (!organization) fail(`organisation « ${slug} » absente`);
  const account = await db.user.findUnique({
    where: { email: devAdminLogin() },
    select: { id: true, organizationId: true, identitySource: true },
  });
  if (!account || account.organizationId !== organization!.id || account.identitySource !== DEV_ADMIN_SOURCE) {
    fail('compte admin local absent : rien à équiper d’une session');
  }
  const token = randomBytes(32).toString('base64url');
  await db.session.create({
    data: {
      id: createHash('sha256').update(token).digest('hex'),
      userId: account.id,
      expiresAt: new Date(Date.now() + 3_600_000),
      userAgent: 'sonde-harnais',
      subjectVersion: null,
    },
  });
  console.log(JSON.stringify({ seeded: true, userId: account.id }));
}

/** Changement de mot de passe VOLONTAIRE, par le service du produit : c'est
 *  l'état dans lequel se trouve un exploitant qui a changé son mot de passe
 *  après l'installation. */
async function changePassword(db: PrismaClient, slug: string) {
  const organization = await readOrganization(db, slug);
  if (!organization) fail(`organisation « ${slug} » absente`);
  const newPassword = (process.env.TEMPO_PROBE_NEW_PASSWORD ?? '').trim();
  if (newPassword.length < 12) fail('TEMPO_PROBE_NEW_PASSWORD absent ou trop court.');
  const account = await db.user.findUnique({
    where: { email: devAdminLogin() },
    select: { id: true, organizationId: true },
  });
  if (!account || account.organizationId !== organization!.id) fail('compte admin local absent.');
  const result = await changeAccountPasswordWithProof({
    userId: account.id,
    organizationId: organization!.id,
    currentPassword: (process.env.TEMPO_PROBE_CURRENT_PASSWORD ?? '').trim(),
    newPassword,
  });
  if (!result.ok) fail(`changement refusé : ${result.reason}`);
  console.log(JSON.stringify({ changed: true, userId: account.id }));
}

async function main() {
  const mode = parseMode(process.argv.slice(2));
  const slug = (process.env.TEMPO_PROBE_ORGANIZATION ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(slug)) fail('TEMPO_PROBE_ORGANIZATION absent ou invalide.');
  const db = client();
  try {
    if (mode === 'snapshot') await snapshot(db, slug);
    else if (mode === 'seed-session') await seedSession(db, slug);
    else await changePassword(db, slug);
  } finally {
    await db.$disconnect();
  }
}

main().catch((error) => {
  console.error(`probe-dev-admin: échec — ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
