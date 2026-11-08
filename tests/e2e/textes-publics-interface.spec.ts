import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

// Relecture croisée de la vague 3 (constat R3, lots 18 et 19) : interface des
// textes publics, sur la badgeuse et les pages publiques.

let client: pg.Client;
const PRIVACY = { privacy: { body: '## Responsable\nNovaTech.', updatedAt: new Date().toISOString() } };

test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
  await client.query(
    `UPDATE "Organization" SET settings = jsonb_set(COALESCE(settings::jsonb, '{}'::jsonb), '{legalTexts}', $1::jsonb) WHERE slug = 'novatech'`,
    [JSON.stringify(PRIVACY)],
  );
});
test.afterAll(async () => {
  await client.query(`UPDATE "Organization" SET settings = COALESCE(settings::jsonb, '{}'::jsonb) - 'legalTexts' WHERE slug = 'novatech'`);
  await client.end();
});


async function login(page: Page, email: string) {
  page.setDefaultTimeout(15_000);
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
}

// Décalages de mise en page subis par le contenu de la page. Le pied « Textes
// de l'organisation » est écarté : sur grand écran, il glisse sous la ligne de
// flottaison quand la page remplace l'écran de chargement, avec ou sans note
// (mesure distincte de ce correctif).
async function observeLayoutShifts(page: Page) {
  await page.addInitScript(() => {
    const target = window as unknown as { tempoShifts: number[] };
    target.tempoShifts = [];
    const inFooter = (node: Node | null) => Boolean((node instanceof Element ? node : node?.parentElement)?.closest('footer'));
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as unknown as Array<{ value: number; hadRecentInput: boolean; sources: Array<{ node: Node | null }> }>) {
        if (!entry.hadRecentInput && entry.sources.some((source) => !inFooter(source.node))) target.tempoShifts.push(entry.value);
      }
    }).observe({ type: 'layout-shift', buffered: true });
  });
}

const totalShift = (page: Page) => page.evaluate(() => (window as unknown as { tempoShifts: number[] }).tempoShifts.reduce((sum, value) => sum + value, 0));

test('badgeuse : la note est rendue sans décaler la page, avant comme après lecture @mobile', async ({ page }) => {
  await login(page, 'collaborateur@tempo.local');
  // La note est dans le HTML du serveur, pas insérée après l'hydratation.
  expect(await (await page.request.get('/pointage')).text()).toContain('aria-label="Masquer ce lien"');
  await observeLayoutShifts(page);
  await page.goto('/pointage');
  await expect(page.getByRole('note')).toBeVisible();
  await page.waitForTimeout(500);
  expect(await totalShift(page)).toBeLessThan(0.01);

  await page.getByRole('button', { name: 'Masquer ce lien' }).click();
  await expect(page.getByRole('note')).toHaveCount(0);
  expect(await (await page.request.get('/pointage')).text()).not.toContain('aria-label="Masquer ce lien"');
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Badgeuse' })).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.getByRole('note')).toHaveCount(0);
  expect(await totalShift(page)).toBeLessThan(0.01);
});

test('badgeuse : « Masquer ce lien » est une cible de 44 px @mobile', async ({ page }) => {
  await login(page, 'collaborateur@tempo.local');
  await page.goto('/pointage');
  const box = await page.getByRole('button', { name: 'Masquer ce lien' }).boundingBox();
  expect(box && Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
});

test('badgeuse : masquer le lien au clavier ne perd pas le focus @mobile', async ({ page }) => {
  await login(page, 'collaborateur@tempo.local');
  await page.goto('/pointage');
  await page.getByRole('button', { name: 'Masquer ce lien' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('note')).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BODY');
  // Le premier contrôle qui suit la note : le choix d'équipe.
  await expect(page.getByRole('form', { name: 'Choisir mon équipe' }).getByRole('combobox')).toBeFocused();
});

test('depuis la badgeuse, la page publique offre un retour à l’application @mobile', async ({ page, browser }) => {
  await login(page, 'collaborateur@tempo.local');
  await page.goto('/pointage');
  await page.getByRole('link', { name: 'la consulter' }).click();
  await page.waitForURL('**/confidentialite**');
  const access = page.getByRole('navigation', { name: 'Accès à Tempo' });
  await expect(access.getByRole('link', { name: 'Retour à Tempo' })).toHaveAttribute('href', '/pointage');
  await expect(access.getByRole('link', { name: 'Se connecter' })).toHaveCount(0);
  await expect(access.getByRole('link', { name: 'Demander un accès' })).toHaveCount(0);
  // Sans paramètre de retour : l'accueil de l'application.
  await page.goto('/confidentialite?espace=novatech');
  await expect(access.getByRole('link', { name: 'Retour à Tempo' })).toHaveAttribute('href', '/accueil');
  // Un retour hors de l'application est ignoré.
  await page.goto('/confidentialite?espace=novatech&retour=%2F%2Fexemple.fr');
  await expect(access.getByRole('link', { name: 'Retour à Tempo' })).toHaveAttribute('href', '/accueil');

  // Visiteur sans session : la page reste celle d'un visiteur.
  const visitor = await browser.newPage();
  try {
    await visitor.goto('/confidentialite?espace=novatech&retour=%2Fpointage');
    const visitorAccess = visitor.getByRole('navigation', { name: 'Accès à Tempo' });
    await expect(visitorAccess.getByRole('link', { name: 'Se connecter' })).toHaveAttribute('href', '/login');
    await expect(visitorAccess.getByRole('link', { name: 'Demander un accès' })).toHaveAttribute('href', '/demande-compte?espace=novatech');
    await expect(visitorAccess.getByRole('link', { name: 'Retour à Tempo' })).toHaveCount(0);
  } finally {
    await visitor.close();
  }
});

test('texte non publié : la 404 garde le thème de la personne @mobile', async ({ page }) => {
  const response = await page.goto('/accessibilite?espace=novatech');
  expect(response?.status()).toBe(404);
  await expect(page.getByRole('heading', { level: 1, name: 'Page introuvable' })).toBeVisible();
  // Sans préférence : le sombre, par défaut comme sur le reste de Tempo.
  await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(true);
  // Préférence claire mémorisée : elle est respectée.
  await page.evaluate(() => localStorage.setItem('tempo-theme', 'light'));
  expect((await page.goto('/accessibilite?espace=novatech'))?.status()).toBe(404);
  await expect(page.getByRole('heading', { level: 1, name: 'Page introuvable' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(false);
});

test('demande de compte : les liens des textes publics sont des cibles de 44 px @mobile', async ({ page }) => {
  await page.goto('/demande-compte?espace=novatech');
  const box = await page.getByRole('link', { name: 'Données personnelles' }).boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
});

// Le pied « Textes de l'organisation » ne doit pas glisser pendant le
// chargement d'une page connectée (écran de chargement puis contenu).
test('pied des textes publics : aucun décalage au chargement des pages connectées', async ({ page }) => {
  await login(page, 'collaborateur@tempo.local');
  await page.addInitScript(() => {
    const target = window as unknown as { footerShifts: number[] };
    target.footerShifts = [];
    const inFooter = (node: Node | null) => Boolean((node instanceof Element ? node : node?.parentElement)?.closest('footer'));
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as unknown as Array<{ value: number; hadRecentInput: boolean; sources: Array<{ node: Node | null }> }>) {
        if (!entry.hadRecentInput && entry.sources.some((source) => inFooter(source.node))) target.footerShifts.push(entry.value);
      }
    }).observe({ type: 'layout-shift', buffered: true });
  });
  for (const path of ['/accueil', '/pointage', '/mes-conges']) {
    await page.goto(path);
    await expect(page.getByRole('list', { name: 'Textes de l’organisation' }).last()).toBeAttached();
    await page.waitForTimeout(500);
    const shift = await page.evaluate(() => (window as unknown as { footerShifts: number[] }).footerShifts.reduce((sum, value) => sum + value, 0));
    expect(`${path}:${shift.toFixed(3)}`).toBe(`${path}:0.000`);
  }
});
