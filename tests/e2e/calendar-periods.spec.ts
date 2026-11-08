import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD } from './environment';

async function login(page: Page) {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill('admin@tempo.local');
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await page.waitForURL('**/accueil');
}

test('calendrier trimestre/semestre, équipes et filtre conservé @mobile', async ({ page }) => {
  await login(page);
  await page.goto('/calendrier?mois=2026-11&affichage=planning&periode=trimestre&equipe=toutes');
  const calendar = page.locator('#calendrier-surface');
  await expect(calendar.getByRole('columnheader', { name: /^Octobre$/i })).toBeVisible();
  await expect(calendar.getByRole('columnheader', { name: /^Décembre$/i })).toBeAttached();
  const group = calendar.locator('[data-calendar-group="Plateforme"]');
  const toggle = group.getByRole('button', { expanded: true });
  await toggle.click();
  await expect(group.getByText('Léa Robin', { exact: true })).toHaveCount(0);
  await group.getByRole('button', { expanded: false }).click();
  await page.getByLabel('Rechercher un collaborateur').fill('Léa');
  await page.getByRole('button', { name: 'Filtrer', exact: true }).click();
  await expect(page).toHaveURL(/recherche=L/);
  await page.getByLabel('Période', { exact: true }).selectOption('semestre');
  await expect(page).toHaveURL(/periode=semestre/);
  await expect(page).toHaveURL(/recherche=L/);
  await expect(calendar.getByRole('columnheader', { name: /^Juillet$/i })).toBeVisible();
  await expect(calendar.getByRole('columnheader', { name: /^Décembre$/i })).toBeAttached();
  await expect(calendar.getByText('Léa Robin', { exact: true })).toBeVisible();
  await expect(calendar.getByText('Julie Mercier', { exact: true })).toHaveCount(0);
});

test('le contrat temporaire se règle dans le compte et ne crée aucune infobulle', async ({ page }) => {
  await login(page);
  const openMember = async () => {
    await page.goto('/admin/utilisateurs');
    await page.getByRole('button').filter({ hasText: 'collaborateur@tempo.local' }).click();
  };
  await openMember();
  await page.getByLabel(/^Contrat temporaire/).check();
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Enregistrer', exact: true })).toHaveCount(0);
  await page.goto('/calendrier?mois=2026-10&affichage=planning&periode=mois&equipe=toutes&recherche=L%C3%A9a');
  const marker = page.locator('[data-temporary-contract]').first();
  await expect(marker).toBeVisible();
  await expect(marker).not.toHaveAttribute('title');
  await marker.hover();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await openMember();
  await expect(page.getByLabel(/^Contrat temporaire/)).toBeChecked();
  await page.getByLabel(/^Contrat temporaire/).uncheck();
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Enregistrer', exact: true })).toHaveCount(0);
});
