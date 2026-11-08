import { test, expect, type Page } from '@playwright/test';
import { E2E_PASSWORD } from './environment';

async function login(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await page.waitForURL('**/accueil');
}

test('la capture charge seulement le thème choisi, même si le système préfère l’autre @release @mobile', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.addInitScript(() => localStorage.setItem('tempo-theme', 'dark'));
  const images: string[] = [];
  page.on('request', (request) => { if (request.resourceType() === 'image') images.push(decodeURIComponent(request.url())); });
  await page.goto('/');
  const capture = page.locator('#ecrans img');
  await expect(capture).toHaveCount(1);
  await expect.poll(() => capture.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  expect(images.some((url) => url.includes('team-planning-dark'))).toBe(true);
  expect(images.some((url) => url.includes('team-planning-light'))).toBe(false);
  await page.getByRole('button', { name: 'Passer en mode clair', exact: true }).click();
  await expect(capture).toHaveAttribute('src', /team-planning-light/);
  await expect.poll(() => capture.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
});

test('la palette s’ouvre à la demande et rend le focus au bouton @release', async ({ page }) => {
  await login(page, 'admin@tempo.local');
  const trigger = page.getByRole('button', { name: /Rechercher.*K/ }).first();
  await trigger.focus();
  await trigger.click();
  const input = page.getByRole('combobox', { name: 'Rechercher une action ou un collaborateur' });
  await expect(input).toBeFocused();
  await input.press('ArrowDown');
  await input.press('Tab');
  await expect(input).toBeFocused();
  await input.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Palette de commandes' })).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Control+k');
  await expect(input).toBeFocused();
  await page.keyboard.press('Control+k');
  await expect(input).toHaveCount(0);
});

test('le pilotage est visible pour la plateforme et indisponible en DEV @release @mobile', async ({ page }) => {
  await login(page, 'admin@tempo.local');
  await page.goto('/admin');
  await page.getByRole('link', { name: 'Tâches automatiques', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Tâches automatiques', exact: true })).toBeVisible();
  await expect(page.getByText('Le pilotage des tâches est disponible sur la production du VPS.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Activer la planification', exact: true })).toHaveCount(0);
});

test('un collaborateur n’accède pas au pilotage de la plateforme @release', async ({ page }) => {
  await login(page, 'collaborateur@tempo.local');
  await page.goto('/admin/taches');
  await expect(page).toHaveURL(/\/accueil$/);
});
