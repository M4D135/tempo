// Vérifie, CÔTÉ HÔTE, que le magasin d'identités est peuplé par les VRAIS
// outils du produit — et non par une fixture artificielle.
//
// FICHIER RÉSERVÉ AU HARNAIS D'INTÉGRATION. Il ne crée rien : il lit l'état
// laissé par `deploy/linux/bootstrap/bootstrap-tenant.ts` (organisation +
// humain local) puis par `scripts/migrate-identity-host.ts` (rattachement au
// magasin). Un sujet créé hors de tout compte User rendrait la connexion
// applicative impossible — `subjectOriginOrganizationSlug` renverrait null et
// l'ouverture DEV contrôlée échouerait en « origin_mismatch » : cette sonde est
// précisément là pour rendre ce cas visible au lieu de le masquer.
//
// Aucune empreinte ne sort : seul un identifiant de comparaison (sha256 tronqué)
// est rendu, pour qu'une relance puisse prouver qu'elle n'a rien fait pivoter.
import { db } from '@/server/db';
import { assertEnvironmentDatabase } from '@/server/domain/database-target';
import { assertTestOnlyTarget } from './guard-test-only';
import { identityMode, isIdentityHost } from '@/server/identity/config';
import { createHash } from 'node:crypto';

class ProbeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProbeError';
  }
}

function fail(message: string): never {
  throw new ProbeError(message);
}

function safeCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,39}$/.test(code)) return code;
  }
  return 'erreur_technique';
}

/** Identifiant de comparaison d'une empreinte : jamais la valeur elle-même. */
function fingerprint(value: string | null): string | null {
  return value ? createHash('sha256').update(value).digest('hex').slice(0, 16) : null;
}

async function main() {
  if (identityMode() !== 'shared') fail('le processus hôte n’est pas en mode partagé.');
  if (!isIdentityHost()) fail('ce processus n’est pas déclaré hôte du magasin.');

  const email = (process.env.TEMPO_PROBE_SHARED_EMAIL ?? '').trim().toLowerCase();
  const slug = (process.env.TEMPO_PROBE_ORGANIZATION ?? '').trim().toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) fail('TEMPO_PROBE_SHARED_EMAIL absent ou invalide.');
  if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(slug)) fail('TEMPO_PROBE_ORGANIZATION absent ou invalide.');

  // Les deux gardes, AVANT le premier mot demandé au magasin.
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) fail('DATABASE_URL manquant : aucune vérification tentée.');
  assertEnvironmentDatabase(connectionString, process.env.TEMPO_ENV);
  assertTestOnlyTarget(connectionString, process.env.TEMPO_ENV);

  // Le service du produit et cette sonde emploient le MÊME singleton
  // (src/server/db) : c'est lui, et lui seul, qui est déconnecté en finally.
  try {
    const user = await db.user.findFirst({
      where: { email, organization: { slug } },
      select: {
        id: true, email: true, role: true, status: true, deletedAt: true,
        isSuperAdmin: true, identitySource: true, identitySubjectId: true,
        passwordHash: true, mustChangePassword: true,
        organization: { select: { id: true, slug: true } },
      },
    });
    if (!user) fail('aucun compte humain de cette organisation sur l’hôte : la fixture n’a pas été créée par le bootstrap.');

    const subject = user.identitySubjectId
      ? await db.identitySubject.findUnique({
        where: { id: user.identitySubjectId },
        select: { id: true, email: true, status: true, version: true, passwordHash: true },
      })
      : null;

    const sessions = await db.session.count({ where: { userId: user.id } });
    // Aucun acteur technique ne doit traîner d'élévation sur l'hôte non plus.
    const privilegedActors = await db.user.count({
      where: { organizationId: user.organization.id, identitySource: 'bootstrap-actor', isSuperAdmin: true },
    });
    // Un humain de l'hôte ne doit JAMAIS détenir la super-administration : c'est
    // ce qui rendrait détectable un héritage indu vers DEV.
    const privilegedHumans = await db.user.count({
      where: { organizationId: user.organization.id, isSuperAdmin: true, deletedAt: null, identitySource: 'shared' },
    });

    console.log(JSON.stringify({
      humanExists: true,
      humanActive: user.status === 'ACTIVE' && user.deletedAt === null,
      // Rattachement réel au magasin, et plus un sujet orphelin.
      linkedToSubject: user.identitySubjectId !== null && subject !== null,
      sourceIsShared: user.identitySource === 'shared',
      subjectActive: subject?.status === 'ACTIVE',
      // Adresse du sujet identique à celle du compte : l'origine est cohérente.
      subjectEmailMatches: subject !== null && subject.email === user.email,
      // L'origine d'organisation est bien celle que le client DEV attend.
      originSlugMatches: user.organization.slug === slug,
      humanNotSuperAdmin: user.isSuperAdmin === false,
      noPrivilegedHumans: privilegedHumans === 0,
      noPrivilegedActors: privilegedActors === 0,
      // Empreintes comparées d'une exécution à l'autre, sans jamais les révéler.
      userHash: fingerprint(user.passwordHash),
      subjectHash: fingerprint(subject?.passwordHash ?? null),
      // Les deux empreintes doivent avoir été déplacées ensemble, pas dupliquées
      // en divergence : le script de migration reprend l'empreinte existante.
      hashesAligned: subject !== null && fingerprint(user.passwordHash) === fingerprint(subject.passwordHash),
      subjectVersion: subject?.version ?? null,
      sessions,
      mustChangePassword: user.mustChangePassword,
    }));
  } finally {
    await db.$disconnect();
  }
}

main().catch((error) => {
  if (error instanceof ProbeError) {
    console.error(`probe-shared-store: ${error.message}`);
  } else {
    console.error(`probe-shared-store: échec technique (${safeCode(error)})`);
  }
  process.exitCode = 1;
});
