#!/usr/bin/env node
// Captures historiques du calendrier et des congés, conservées pour la documentation.
// Pour la vitrine actuelle : scripts/capture-team-screens.ts.
// Génère trois vues en clair/sombre, au format 16:9.
// Prérequis : serveur local + base de capture contenant uniquement des données
// fictives. L'identité attendue est configurable sans modifier le seed normal.
//   CAPTURE_FIRST_NAME=David node scripts/capture-screens.mjs http://localhost:3105

import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const BASE = (process.argv[2] || 'http://localhost:3105').replace(/\/$/, '');
const OUT = 'public/screenshots';
const PASSWORD = process.env.DEV_SEED_PASSWORD || 'tempo-dev';
const EMAIL = process.env.CAPTURE_EMAIL || 'collaborateur@tempo.local';
const EXPECTED_FIRST_NAME = process.env.CAPTURE_FIRST_NAME || 'Léa';

const baseUrl = new URL(BASE);
if (!['127.0.0.1', 'localhost', '::1'].includes(baseUrl.hostname)) {
  throw new Error(
    'Captures refusées : utilisez une instance locale avec des données fictives.',
  );
}

mkdirSync(OUT, { recursive: true });

// Chrome/Chromium système : les VPS n'ont souvent pas le binaire Playwright
// en cache. Le canal « chrome » résout le chemin installé partout.
const browser = await chromium.launch({ channel: 'chrome' });

async function openSession(theme) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
    locale: 'fr-FR',
    timezoneId: 'Europe/Paris',
    reducedMotion: 'reduce',
  });

  await context.addInitScript((selectedTheme) => {
    try {
      localStorage.setItem('tempo-theme', selectedTheme);
      // Captures à visage production : pas de badge DEV dans les images.
      document.head.insertAdjacentHTML(
        'beforeend',
        '<style>header .bg-solar-soft{display:none!important}</style>',
      );
    } catch {}
  }, theme);

  const page = await context.newPage();
  await page.goto(`${BASE}/login`);
  await page.getByLabel('Adresse email').fill(EMAIL);
  await page.getByLabel('Mot de passe').fill(PASSWORD);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await page.waitForURL('**/accueil');
  await page
    .getByRole('heading', { name: `Bonjour, ${EXPECTED_FIRST_NAME}` })
    .waitFor();
  await page.evaluate(() => document.fonts.ready);

  return { context, page };
}

async function capture(page, name) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: `${OUT}/${name}.jpg`,
    type: 'jpeg',
    quality: 90,
    animations: 'disabled',
  });
}

async function prepareCalendar(page) {
  await page.goto(
    `${BASE}/calendrier?mois=2026-08&vue=planning&jour=2026-08-10&equipe=toutes`,
  );
  await page.getByRole('heading', { name: 'Calendrier' }).waitFor();
  await page.getByRole('combobox', { name: 'Vue du calendrier' }).waitFor();
  await page.getByRole('heading', { name: 'lundi 10 août 2026' }).waitFor();
  await page.evaluate(() => window.scrollTo({ top: 0, left: 0 }));
}

async function prepareImpact(page) {
  await page.goto(
    `${BASE}/poser?start=2026-08-10&end=2026-08-14&startPart=MORNING&endPart=AFTERNOON`,
  );
  await page.getByRole('radio', { name: /Congés payés/ }).click();
  await page.getByRole('button', { name: 'Continuer' }).click();
  await page.getByRole('heading', { name: 'Impact sur l’équipe' }).waitFor();
}

for (const theme of ['light', 'dark']) {
  const { context, page } = await openSession(theme);

  await capture(page, `dashboard-desktop-${theme}`);
  await prepareCalendar(page);
  await capture(page, `calendar-planning-${theme}`);
  await prepareImpact(page);
  await capture(page, `leave-impact-${theme}`);
  await context.close();
}

await browser.close();
console.log('Captures clair/sombre écrites dans', OUT);
