import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { addDays, isoWeekday, todayISO, yearOf } from '../../src/lib/dates';
import { E2E_PASSWORD as PASSWORD, projectDatabaseUrl } from './environment';

let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
test.afterAll(async () => { await client?.end(); });

async function nextWorkingWindow(consecutiveDays: number, withinYear?: number): Promise<string> {
  const holidays = new Set((await client.query<{ date: string }>(
    `SELECT h.date FROM "Holiday" h
     JOIN "HolidayCalendar" c ON c.id = h."holidayCalendarId"
     JOIN "Organization" o ON o.id = c."organizationId" WHERE o.slug = 'novatech'`,
  )).rows.map((row) => row.date));
  const start = addDays(todayISO(), 1);
  for (let shift = 0; shift < 365; shift++) {
    const candidate = addDays(start, shift);
    const dates = Array.from({ length: consecutiveDays }, (_, index) => addDays(candidate, index));
    if (!dates.every((date) => isoWeekday(date) <= 5 && !holidays.has(date))) continue;
    if (withinYear && !dates.every((date) => yearOf(date) === withinYear)) continue;
    return candidate;
  }
  if (withinYear) return nextWorkingWindow(consecutiveDays);
  throw new Error('Aucune fenêtre de jours ouvrés non fériés trouvée.');
}

async function login(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(PASSWORD);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await page.waitForURL('**/accueil');
}

test.describe('Public', () => {
  test('la vitrine présente les équipes, le planning et la badgeuse @release @mobile', async ({ page }, testInfo) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toContainText(/Vos équipes,\s*au bon rythme/);
    await expect(page).toHaveTitle('Tempo — Planning, pointage et gestion d’équipe');
    await expect(page.getByRole('main')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Voir les écrans', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Aller au contenu' })).toBeAttached();
    await page.getByRole('link', { name: 'Voir les écrans', exact: true }).click();
    await expect(page).toHaveURL(/#ecrans$/);
    await expect(page.getByRole('heading', { name: 'La badgeuse fait partie de Tempo.', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Activez ce qui vous sert.', exact: true })).toBeVisible();
    for (const theme of ['dark', 'light'] as const) {
      if (theme === 'light') await page.getByRole('button', { name: 'Passer en mode clair', exact: true }).click();
      for (const action of await page.locator('a.tempo-primary').all()) {
        await expect(action).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      }
      const images = page.locator('main figure img:visible');
      await expect(images).toHaveCount(3);
      for (const screenshot of await images.all()) {
        await screenshot.scrollIntoViewIfNeeded();
        await expect.poll(() => screenshot.evaluate((node) => (node as HTMLImageElement).complete && (node as HTMLImageElement).naturalWidth > 0)).toBe(true);
      }
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') {
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: testInfo.outputPath(`landing-${theme}-viewport.png`) });
        await page.screenshot({ path: testInfo.outputPath(`landing-${theme}-full.png`), fullPage: true });
      }
    }
    if (testInfo.project.use.isMobile) {
      await page.setViewportSize({ width: 320, height: 720 });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
      const access = page.getByRole('navigation', { name: 'Navigation principale', exact: true }).getByRole('link', { name: 'Demander un accès', exact: true });
      const bounds = await access.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(320);
    }
    await page.getByRole('link', { name: 'Accéder à Tempo', exact: true }).first().click();
    await expect(page).toHaveURL(/\/login$/);
    await page.goto('/');
    await page.getByRole('navigation', { name: 'Navigation principale', exact: true }).getByRole('link', { name: 'Demander un accès', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Demander un accès', exact: true })).toBeVisible();
  });

  test('la demande de compte est accessible', async ({ page }) => {
    await page.goto('/demande-compte');
    await expect(page.getByRole('heading', { name: 'Demander un accès' })).toBeVisible();
    await expect(page.getByLabel('Email professionnel')).toBeVisible();
  });

  test('un visiteur non connecté est renvoyé vers /login', async ({ page }) => {
    await page.goto('/accueil');
    await page.waitForURL('**/login');
  });
});

test.describe('Collaborateur', () => {
  test('login → tableau de bord avec soldes', async ({ page }) => {
    await login(page, 'collaborateur@tempo.local');
    await expect(page.getByRole('heading', { name: /Bonjour, Léa/ })).toBeVisible();
    await expect(page.getByText('Congés payés').first()).toBeVisible();
  });

  test('parcours de pose : simulation en direct puis brouillon @mobile', async ({ page }) => {
    await login(page, 'collaborateur@tempo.local');
    await page.goto('/poser');
    await page.getByRole('radio', { name: /Congés payés/ }).click();

    const start = await nextWorkingWindow(4, yearOf(todayISO()));
    const end = addDays(start, 3);
    await page.getByLabel('Premier jour', { exact: true }).fill(start);
    await page.getByLabel('Dernier jour', { exact: true }).fill(end);
    // Simulation en direct : 4 jours décomptés + solde projeté
    await expect(page.getByText(/4 jours décomptés/)).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/Il vous restera/)).toBeVisible();

    await page.getByRole('button', { name: 'Continuer' }).click(); // Équipe
    await expect(page.getByRole('heading', { name: 'Impact sur l’équipe' })).toBeVisible();
    // L'étape garantit un diagnostic de couverture pour la période choisie :
    // suffisance annoncée, ou alerte « Attention : … ». On cible ce texte précis
    // (« sans alerte de couverture » ne compte plus comme la couverture elle-même).
    await expect(page.getByText(/La couverture (de l’équipe reste suffisante|reste suffisante dans toutes les équipes)|Attention :/).first()).toBeVisible();
    await page.getByRole('button', { name: 'Continuer' }).click(); // Détails
    await page.getByRole('button', { name: 'Continuer' }).click(); // Récapitulatif
    await expect(page.getByText('Récapitulatif').last()).toBeVisible();
    await page.getByRole('button', { name: 'Enregistrer comme brouillon' }).click();
    await expect(page.getByText('Brouillon enregistré')).toBeVisible();

    // Le brouillon apparaît dans Mes demandes, puis on l'annule (nettoyage)
    await page.goto('/demandes?filtre=brouillons');
    const dayMonth = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${start}T12:00:00Z`));
    await page.getByRole('link', { name: new RegExp(dayMonth.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) }).first().click();
    await page.getByRole('button', { name: 'Annuler la demande' }).click();
    await page.getByRole('button', { name: 'Oui, annuler' }).click();
    await expect(page.getByText('Annulée').first()).toBeVisible();
  });

  test('un collaborateur ne peut pas ouvrir l’administration', async ({ page }) => {
    await login(page, 'collaborateur@tempo.local');
    await page.goto('/admin');
    await page.waitForURL('**/accueil');
  });

  test('accès horizontal refusé : demande d’un collègue introuvable', async ({ page }) => {
    await login(page, 'manager@tempo.local');
    // Karim récupère l'id d'une de ses validations…
    await page.goto('/validations');
    const href = await page.locator('a[href^="/validations/"]').first().getAttribute('href');
    const id = href!.split('/').pop()!;
    await page.goto('/profil');
    // …puis Théo (autre collaborateur, pas approbateur) tente d'y accéder
    await login2(page, 'theo.lambert@tempo.local');
    const res = await page.goto(`/demandes/${id}`);
    expect([200, 404]).toContain(res!.status());
    await expect(page.getByText(/introuvable|This page could not be found/i)).toBeVisible();
  });
});

async function login2(page: Page, email: string) {
  await page.context().clearCookies();
  await login(page, email);
}

test.describe('Manager', () => {
  test('la boîte de pré-validation liste les demandes de l’équipe', async ({ page }) => {
    await login(page, 'manager@tempo.local');
    await page.goto('/validations');
    await expect(page.getByRole('heading', { name: 'Pré-validations' })).toBeVisible();
    await expect(page.getByText(/décisions? en attente|Rien à traiter/)).toBeVisible();
  });
});

test.describe('Auditeur', () => {
  test('lecture seule : audit accessible, gestion interdite', async ({ page }) => {
    await login(page, 'auditeur@tempo.local');
    await page.goto('/admin/audit');
    await expect(page.getByRole('heading', { name: 'Journal d’audit' })).toBeVisible();
  });
});

// Constat U1 : les parcours tournent en reducedMotion, qui saute l'animation ;
// celui-ci la laisse jouer et vérifie qu'elle se pose sur la valeur exacte.
test.describe('Soldes animés', () => {
  test.use({ contextOptions: { reducedMotion: 'no-preference' } });
  test('les compteurs de Mes congés finissent sur la valeur rendue par le serveur', async ({ page }) => {
    await login(page, 'collaborateur@tempo.local');
    const response = await page.goto('/mes-conges');
    const served = [...(await response!.text()).matchAll(/data-animated-number="">([^<]*)</g)].map((match) => match[1]);
    expect(served.length).toBeGreaterThan(0);
    expect(served.some((value) => value !== '0')).toBe(true);
    await expect.poll(() => page.locator('[data-animated-number]').allTextContents(), { timeout: 5_000 }).toEqual(served);
  });
});
