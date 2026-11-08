// Capture d'écran du centre de documentation.
//
// Usage (dev uniquement) :
//   TEMPO_ENV=dev DATABASE_URL="$DEV_DATABASE_URL" \
//     BASE_URL=http://127.0.0.1:3401 pnpm tsx scripts/capture-docs.ts
//
// Crée si besoin un compte de capture ADMIN dans la base de développement
// (jamais prod — garde assertDestructiveDevelopmentDatabase). Les pages
// produit (accueil, calendrier, pilotage) sont capturées avec le persona
// MANAGER du seed — des données réalistes — tandis que le centre de
// documentation exige le compte d'administration de capture.

import path from 'node:path';
import { chromium, type Page } from '@playwright/test';
import { hashPassword } from '../src/server/auth-password';
import { db } from '../src/server/db';
import { assertDestructiveDevelopmentDatabase } from '../src/server/domain/database-target';

const BASE_URL = process.env.BASE_URL ?? 'http://127.0.0.1:3401';
const DEV_DATABASE_URL = process.env.DATABASE_URL;
const TEMPO_ENV = process.env.TEMPO_ENV;
const OUT_DIR = path.join(process.cwd(), 'public', 'screenshots');

const ADMIN_EMAIL = 'capture.admin@tempo.local';
const ADMIN_PASSWORD = 'capture-docs-2026';
const PERSONA_EMAIL = process.env.CAPTURE_EMAIL ?? 'manager@tempo.local';
const PERSONA_PASSWORD = process.env.DEV_SEED_PASSWORD || 'tempo-dev';

async function ensureCaptureAdmin(): Promise<void> {
  if (!DEV_DATABASE_URL || !TEMPO_ENV) {
    throw new Error('DATABASE_URL et TEMPO_ENV=dev sont indispensables.');
  }
  // Refuse toute cible qui n'est pas une base de dev locale.
  assertDestructiveDevelopmentDatabase(DEV_DATABASE_URL, TEMPO_ENV);

  const existing = await db.user.findUnique({ where: { email: ADMIN_EMAIL } });
  if (existing) return;

  const organization = await db.organization.findFirst();
  if (!organization) throw new Error('Aucune organisation : seedez d’abord la base de dev.');
  const adminRole = await db.aclRole.findFirst({
    where: { organizationId: organization.id, name: 'Administration' },
  });
  if (!adminRole) throw new Error('Rôle « Administration » absent : migrez les ACL (scripts/migrate-acl.ts).');

  const passwordHash = await hashPassword(ADMIN_PASSWORD);
  const user = await db.user.create({
    data: {
      organizationId: organization.id,
      email: ADMIN_EMAIL,
      firstName: 'Capte',
      lastName: 'Docs',
      displayName: 'Capte Docs',
      role: 'ADMIN',
      status: 'ACTIVE',
      passwordHash,
      mustChangePassword: false,
    },
  });
  await db.userAclRole.create({ data: { userId: user.id, roleId: adminRole.id } });
  console.log('Compte de capture admin créé :', ADMIN_EMAIL);
}

async function newCaptureContext(browser: Awaited<ReturnType<typeof chromium.launch>>) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: 'fr-FR',
    timezoneId: 'Europe/Paris',
    reducedMotion: 'reduce',
  });
  await context.addInitScript(() => {
    try {
      // Captures à visage production : pas de badge DEV dans les images.
      document.head.insertAdjacentHTML(
        'beforeend',
        '<style>header .bg-solar-soft{display:none!important}</style>',
      );
    } catch {}
  });
  return context;
}

async function capture(page: Page, name: string, url: string): Promise<void> {
  await page.goto(`${BASE_URL}${url}`, { waitUntil: 'networkidle' });
  // Laisse la mise en page (ambiances, positions) se stabiliser.
  await page.waitForTimeout(700);
  await page.screenshot({
    path: path.join(OUT_DIR, name),
    fullPage: true,
  });
  console.log('✓', name);
}

async function login(page: Page, email: string, password: string): Promise<void> {
  await page.goto(`${BASE_URL}/login`, { waitUntil: 'networkidle' });
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(password);
  await Promise.all([
    page.waitForURL('**/accueil'),
    page.getByRole('button', { name: /Se connecter/ }).click(),
  ]);
  await page.evaluate(() => document.fonts.ready);
}

async function main(): Promise<void> {
  await ensureCaptureAdmin();

  const browser = await chromium.launch({
    channel: 'chrome', // canal système sur le VPS
    headless: true,
  });

  // Persona manager du seed : accueil, calendrier et pilotage avec de
  // vraies données (soldes, demandes, équipes, couverture).
  const personaContext = await newCaptureContext(browser);
  const personaPage = await personaContext.newPage();
  await login(personaPage, PERSONA_EMAIL, PERSONA_PASSWORD);
  await capture(personaPage, 'documentation-accueil.png', '/accueil');
  await capture(personaPage, 'documentation-calendrier-mois.png', '/calendrier?mois=2026-08');
  await capture(personaPage, 'documentation-calendrier-annee-equipe.png', '/calendrier?mois=2026-01&vue=annee');
  await capture(personaPage, 'documentation-pilotage.png', '/pilotage');
  await personaContext.close();

  // Compte d'administration de capture : uniquement le centre de doc.
  const adminContext = await newCaptureContext(browser);
  const adminPage = await adminContext.newPage();
  await login(adminPage, ADMIN_EMAIL, ADMIN_PASSWORD);
  await adminContext.close();

  await browser.close();
  console.log('Terminé — captures dans public/screenshots/.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
