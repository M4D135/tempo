/**
 * Anonymise la copie DEV pendant son rafraîchissement depuis PROD (constat X7).
 * Appelé par deploy/vps/refresh-dev-from-prod.sh sur la base de travail
 * « tempo_dev_refresh_…_test », avant la bascule.
 *
 * Deux secrets distincts, lus hors dépôt et jamais affichés :
 *   - TEMPO_DEV_PASSWORD        : mot de passe des comptes purement locaux de la copie ;
 *   - TEMPO_DEV_ADMIN_PASSWORD  : secret DÉDIÉ du compte admin local, obligatoire pour
 *     le créer, et qui ne peut pas être le mot de passe DEV commun.
 * L'organisation d'accueil est désignée explicitement (TEMPO_DEV_ADMIN_ORG, identifiant
 * ou slug) : aucune organisation n'est choisie « par défaut » en base.
 */
import 'dotenv/config';
import { db } from '../src/server/db';
import { hashPassword } from '../src/server/auth-password';
import { anonymizeDevCopy } from '../src/server/services/dev-anonymization';

async function main() {
  if (process.env.TEMPO_ENV !== 'dev') throw new Error('Anonymisation réservée à TEMPO_ENV=dev.');
  const password = process.env.TEMPO_DEV_PASSWORD;
  if (!password || password.length < 12) throw new Error('TEMPO_DEV_PASSWORD doit contenir au moins 12 caractères.');

  const adminLogin = (process.env.TEMPO_DEV_ADMIN_LOGIN ?? 'admin').trim().toLowerCase();
  const adminSecret = (process.env.TEMPO_DEV_ADMIN_PASSWORD ?? '').trim();
  if (adminSecret && adminSecret.length < 12) throw new Error('TEMPO_DEV_ADMIN_PASSWORD doit contenir au moins 12 caractères.');
  if (adminSecret && adminSecret === password) throw new Error('TEMPO_DEV_ADMIN_PASSWORD doit différer de TEMPO_DEV_PASSWORD.');

  const orgHandle = (process.env.TEMPO_DEV_ADMIN_ORG ?? '').trim();
  const organizationId = orgHandle
    ? (await db.organization.findFirst({
        where: { OR: [{ id: orgHandle }, { slug: orgHandle }] },
        select: { id: true },
      }))?.id ?? orgHandle
    : null;
  if (orgHandle && !organizationId) throw new Error('TEMPO_DEV_ADMIN_ORG ne désigne aucune organisation de la copie.');

  const result = await db.$transaction((tx) => Promise.all([hashPassword(password), adminSecret ? hashPassword(adminSecret) : null])
    .then(([devPasswordHash, devAdminSecretHash]) => anonymizeDevCopy(tx, {
      devPasswordHash,
      keepEmail: process.env.TEMPO_PLATFORM_ADMIN_EMAIL,
      devAdminLogin: adminLogin,
      devAdminSecretHash,
      organizationId,
    })), { timeout: 120_000 });

  const admin = result.devAdminCreated
    ? `admin local « ${adminLogin} » créé`
    : result.devAdminSkipped
      ? `admin local NON créé : ${result.devAdminSkipped}`
      : `admin local « ${adminLogin} » conservé`;
  console.log(`Copie DEV anonymisée : ${result.users} compte(s) ; ${admin}.`);
  if (result.devAdminSkipped) process.exitCode = 1;
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }).finally(() => db.$disconnect());
