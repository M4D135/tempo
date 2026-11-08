import { expect, test } from '@playwright/test';
import { E2E_PASSWORD } from './environment';

// Constats T5 et R4 : l'écran de rétention prévisualise chaque catégorie, ne
// promet plus de conformité et refuse moins d'un an pour l'exploitation.
test('rétention : aperçu par catégorie et minimum légal à la saisie', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill('admin@tempo.local');
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');

  await page.goto('/admin/retention');
  await expect(page.getByText(/faites-les valider par votre délégué à la protection des données/)).toBeVisible();
  await expect(page.getByText(/conformément/)).toHaveCount(0);
  for (const label of ['Sessions expirées', 'Demandes de compte', 'Pointages', 'Services planifiés', 'Relèves']) {
    await expect(page.getByText(label, { exact: true })).toBeVisible();
  }

  const field = page.getByLabel(/Pointages, planning, échanges et relèves/);
  await field.fill('364');
  await field.evaluate((input: HTMLInputElement) => { input.min = ''; });
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'D3171-16' })).toBeVisible();
  await expect(field).toHaveValue('364');
});
