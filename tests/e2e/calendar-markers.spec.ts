import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD as PASSWORD } from './environment';

const YEAR = new Date().getUTCFullYear();

async function login(page: Page) {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill('collaborateur@tempo.local');
  await page.getByLabel('Mot de passe').fill(PASSWORD);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await page.waitForURL('**/accueil');
}

async function expectCombinedMarker(
  page: Page,
  expectedHeight = '5px',
  expectedHatching = true,
) {
  const marker = page.locator('[data-holiday][data-school-holiday]').first();
  await expect(marker).toBeVisible();
  const rail = await marker.evaluate((element) => {
    const style = getComputedStyle(element, '::before');
    return { height: style.height, background: style.backgroundImage };
  });
  expect(rail.height).toBe(expectedHeight);
  expect(rail.background).toContain('linear-gradient');
  if (expectedHatching) {
    expect(rail.background).toContain('repeating-linear-gradient');
  } else {
    expect(rail.background.match(/linear-gradient/g)).toHaveLength(2);
  }
}

test.describe('Repères fériés et scolaires du calendrier', () => {
  test('les quatre affichages détaillés conservent les deux repères', async ({ page }) => {
    await login(page);

    for (const display of ['planning', 'compact', 'calendrier', 'liste']) {
      await page.goto(
        `/calendrier?mois=${YEAR}-08&ancre=${YEAR}-08-15&affichage=${display}&periode=mois&equipe=toutes`,
      );
      await expect(page.getByRole('heading', { name: 'Repères de la période' })).toBeVisible();
      await expect(page.getByText('Grandes vacances', { exact: true }).first()).toBeVisible();
      await expect(page.getByText('Assomption', { exact: true }).first()).toBeVisible();
      await expectCombinedMarker(page);
    }
  });

  test('la carte de chaleur superpose les repères et navigue entre les années', async ({ page }) => {
    await login(page);
    await page.goto(`/calendrier?mois=${YEAR}-01&affichage=chaleur&periode=annee&equipe=toutes`);

    await expect(page.getByRole('link', { name: 'Année précédente' })).toHaveAttribute(
      'href',
      new RegExp(`mois=${YEAR - 1}-01`),
    );
    await expect(page.getByRole('link', { name: 'Année suivante' })).toHaveAttribute(
      'href',
      new RegExp(`mois=${YEAR + 1}-01`),
    );
    await expect(page.getByRole('link', { name: 'Année précédente' })).toHaveAttribute(
      'href',
      /equipe=toutes/,
    );
    await expect(page.getByRole('link', { name: 'Année suivante' })).toHaveAttribute(
      'href',
      /equipe=toutes/,
    );
    await expectCombinedMarker(page, '3px', false);

    const schoolCell = page.locator(
      '[data-school-holiday]:not([data-holiday]).cal-day-marker--tiny',
    ).first();
    const background = await schoolCell.evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(background).not.toBe('rgb(233, 242, 252)');
  });

  test('la liste mobile résume une période une seule fois sans débordement @mobile', async ({ page }) => {
    await login(page);
    await page.goto(`/calendrier?mois=${YEAR}-08&affichage=liste&periode=mois&equipe=toutes`);

    await expect(page.getByText(/Grandes vacances/).first()).toBeVisible();
    await expect(page.getByText(/Zone B · jours travaillés/)).toBeVisible();
    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(hasHorizontalOverflow).toBe(false);
    await expectCombinedMarker(page);
  });
});
