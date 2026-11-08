import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD } from './environment';

const DISPLAYS = ['planning', 'compact', 'calendrier', 'liste', 'chaleur'] as const;
const PERIODS = ['semaine', 'mois', 'trimestre', 'semestre', 'annee'] as const;
const MONTH = '2026-10';

async function login(page: Page) {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill('admin@tempo.local');
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await page.waitForURL('**/accueil');
}

function displaySelect(page: Page) {
  return page.getByLabel('Affichage', { exact: true });
}

function periodSelect(page: Page) {
  return page.getByLabel('Période', { exact: true });
}

test.describe('Affichage et période du calendrier', () => {
  test('les 25 combinaisons se rendent sans erreur et gardent leurs sélecteurs', async ({ page }) => {
    await login(page);

    for (const display of DISPLAYS) {
      for (const period of PERIODS) {
        const errors: string[] = [];
        page.on('pageerror', (error) => {
          // WebKit signale ainsi les préchargements RSC annulés par la navigation suivante.
          if (!error.message.endsWith('due to access control checks.')) errors[errors.length] = error.message;
        });
        await page.goto(
          `/calendrier?mois=${MONTH}&affichage=${display}&periode=${period}&equipe=toutes`,
        );
        await expect(page.locator('#calendrier-surface')).toBeVisible();
        await expect(displaySelect(page)).toHaveValue(display);
        await expect(periodSelect(page)).toHaveValue(period);
        await expect(page.getByLabel('Période affichée', { exact: true })).toBeVisible();
        expect(errors).toEqual([]);
        page.removeAllListeners('pageerror');
      }
    }
  });

  test('un lien profond et un changement de sélecteur restent partageables', async ({ page }) => {
    await login(page);
    await page.goto(`/calendrier?mois=${MONTH}&affichage=chaleur&periode=semestre&equipe=toutes`);

    await expect(displaySelect(page)).toHaveValue('chaleur');
    await expect(periodSelect(page)).toHaveValue('semestre');

    await displaySelect(page).selectOption('calendrier');
    await expect(page).toHaveURL(/affichage=calendrier/);
    await expect(page).toHaveURL(/periode=semestre/);
    await periodSelect(page).selectOption('trimestre');
    await expect(page).toHaveURL(/periode=trimestre/);
    await expect(page).toHaveURL(/affichage=calendrier/);

    await page.reload();
    await expect(displaySelect(page)).toHaveValue('calendrier');
    await expect(periodSelect(page)).toHaveValue('trimestre');
  });

  test('les vues longues ne débordent pas horizontalement @mobile', async ({ page }) => {
    await login(page);

    for (const display of DISPLAYS) {
      await page.goto(`/calendrier?mois=${MONTH}&affichage=${display}&periode=semestre`);
      const hasHorizontalOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(hasHorizontalOverflow, `débordement en ${display}/semestre`).toBe(false);
    }
  });

  test('la liste annuelle amène le jour courant dans la fenêtre', async ({ page }) => {
    await login(page);
    await page.goto(`/calendrier?mois=${MONTH}&affichage=liste&periode=annee`);

    const today = page.locator('#calendrier-surface [data-today]').first();
    await expect(today).toBeVisible();
    const box = await today.boundingBox();
    const viewport = page.viewportSize();
    expect(box).not.toBeNull();
    if (box && viewport) {
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeLessThan(viewport.height);
    }
  });
});
