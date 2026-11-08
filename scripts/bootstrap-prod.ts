// Initialisation d'une base de PRODUCTION vierge : organisation, calendrier de
// fériés France, rythme temps plein, types + politiques par défaut, et UN compte
// administrateur dont le mot de passe reste dans un fichier local privé.
// Option --initialize-empty-production obligatoire. Refuse toute donnée déjà
// présente, même un état partiel ; création atomique. Aucune donnée de démo.

import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { db } from '../src/server/db';
import { hashPassword } from '../src/server/auth-password';
import { randomDefaultAvatar } from '../src/server/default-avatar';
import { todayISO, yearOf } from '../src/lib/dates';
import { assertBusinessDatabaseEmpty } from './lib/deployment-data';
import { DEFAULT_DAILY_MESSAGES_ENABLED } from '../src/server/domain/tenant-template';
import { initializeTenantConfiguration, initializeTenantAdminRoles } from '../src/server/services/initialize-tenant';

const ORG_NAME = process.env.TEMPO_ORG_NAME || 'Estrasse';
const ADMIN_EMAIL = (process.env.TEMPO_ADMIN_EMAIL || 'admin@estrasse.fr').toLowerCase();
const ADMIN_FIRST = process.env.TEMPO_ADMIN_FIRSTNAME || 'Admin';
const ADMIN_LAST = process.env.TEMPO_ADMIN_LASTNAME || 'Tempo';
// Sur une base vierge, ce script crée l'unique opérateur plateforme. L'email
// peut être verrouillé explicitement par l'environnement ; une valeur
// différente du compte bootstrap fait échouer l'initialisation.
const PLATFORM_ADMIN_EMAIL = (
  process.env.TEMPO_PLATFORM_ADMIN_EMAIL || ADMIN_EMAIL
).trim().toLowerCase();

async function main() {
  if (process.argv.slice(2).length !== 1 || process.argv[2] !== '--initialize-empty-production') {
    throw new Error('Initialisation explicite requise : --initialize-empty-production.');
  }
  if (process.env.TEMPO_ENV !== 'prod') throw new Error('Le bootstrap requiert TEMPO_ENV=prod.');
  const credentialsFile = process.env.TEMPO_BOOTSTRAP_CREDENTIALS_FILE;
  if (!credentialsFile || !isAbsolute(credentialsFile)) {
    throw new Error('TEMPO_BOOTSTRAP_CREDENTIALS_FILE doit désigner un nouveau fichier privé par chemin absolu.');
  }
  if (PLATFORM_ADMIN_EMAIL !== ADMIN_EMAIL) {
    throw new Error(
      'TEMPO_PLATFORM_ADMIN_EMAIL doit correspondre à TEMPO_ADMIN_EMAIL pour le bootstrap initial.',
    );
  }

  const year = yearOf(todayISO());
  const password = randomBytes(12).toString('base64url');
  const passwordHash = await hashPassword(password);
  let credentialsCreated = false;
  try {
    await db.$transaction(async (tx) => {
      // Deux provisionnements concurrents ne peuvent pas créer deux tenants.
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '1s'");
      await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext('tempo:initial-production'))");
      await assertBusinessDatabaseEmpty(tx);
      const credentials = await open(credentialsFile, 'wx', 0o600);
      credentialsCreated = true;
      try {
        await credentials.writeFile(JSON.stringify({ email: ADMIN_EMAIL, password }) + '\n');
      } finally {
        await credentials.close();
      }
      const org = await tx.organization.create({
        data: {
          name: ORG_NAME,
          slug: ORG_NAME.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
          dailyMessagesEnabled: DEFAULT_DAILY_MESSAGES_ENABLED,
        },
      });
      await initializeTenantConfiguration(tx, org.id, year);

      const avatar = randomDefaultAvatar();
      const admin = await tx.user.create({
        data: {
          organizationId: org.id,
          email: ADMIN_EMAIL,
          firstName: ADMIN_FIRST,
          lastName: ADMIN_LAST,
          displayName: `${ADMIN_FIRST} ${ADMIN_LAST}`,
          role: 'ADMIN',
          isSuperAdmin: true,
          passwordHash,
          mustChangePassword: true,
          ...avatar,
        },
      });
      await initializeTenantAdminRoles(tx, org.id, admin.id);
      await tx.auditEvent.create({ data: {
        organizationId: org.id, actorId: admin.id,
        action: 'organization.initialized', subjectType: 'organization', subjectId: org.id,
        data: { source: 'explicit-production-bootstrap' },
      } });
    }, { isolationLevel: 'Serializable', timeout: 30_000 });
  } catch (error) {
    if (credentialsCreated) await unlink(credentialsFile).catch(() => {});
    throw error;
  }
  console.log('Bootstrap terminé : organisation et ACL initiales créées dans une transaction.');
  console.log('Identifiants initiaux conservés dans TEMPO_BOOTSTRAP_CREDENTIALS_FILE (mode 600), jamais affichés.');
  console.log('Le changement du mot de passe est obligatoire à la première connexion.');
}

main()
  .catch(() => {
    // Une erreur Prisma peut inclure les valeurs de création, donc un hash de
    // mot de passe ou une identité. Ne jamais la recopier dans le journal.
    console.error('Initialisation refusée ou interrompue. Vérifiez l’option explicite, TEMPO_ENV=prod, la base vierge et le nouveau fichier privé. Aucune donnée existante remplacée.');
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
