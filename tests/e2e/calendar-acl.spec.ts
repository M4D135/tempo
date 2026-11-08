import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD as PASSWORD } from './environment';

async function login(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(PASSWORD);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await page.waitForURL('**/accueil');
}

async function relogin(page: Page, email: string) {
  await page.context().clearCookies();
  await login(page, email);
}

test.describe('ACL du calendrier applicatif', () => {
  test('les profils système voient toutes les équipes actives par défaut', async ({ page }) => {
    await login(page, 'collaborateur@tempo.local');
    await page.goto('/calendrier?mois=2026-08&vue=equipe&equipe=toutes');
    const employeeTeams = page.getByRole('navigation', { name: 'Équipes' });
    await expect(employeeTeams.getByRole('button', { name: 'Toutes', exact: true })).toBeVisible();
    await expect(employeeTeams.getByRole('button', { name: 'Plateforme', exact: true })).toBeVisible();
    await expect(employeeTeams.getByRole('button', { name: 'Support', exact: true })).toBeVisible();
    await expect(page.locator('#calendrier-surface').getByText('Léa Robin', { exact: true })).toBeVisible();
    await expect(page.locator('#calendrier-surface').getByText('Julie Mercier', { exact: true })).toBeVisible();

    await relogin(page, 'manager@tempo.local');
    await page.goto('/calendrier?mois=2026-08&vue=equipe&equipe=toutes');
    const managerTeams = page.getByRole('navigation', { name: 'Équipes' });
    await expect(managerTeams.getByRole('button', { name: 'Plateforme', exact: true })).toBeVisible();
    await expect(managerTeams.getByRole('button', { name: 'Cybersécurité', exact: true })).toBeVisible();
    await expect(managerTeams.getByRole('button', { name: 'Support', exact: true })).toBeVisible();
    await expect(managerTeams.getByRole('button', { name: 'Toutes', exact: true })).toBeVisible();

    await relogin(page, 'auditeur@tempo.local');
    await page.goto('/calendrier?mois=2026-08&vue=equipe&equipe=toutes');
    const auditorTeams = page.getByRole('navigation', { name: 'Équipes' });
    await expect(auditorTeams.getByRole('button', { name: 'Toutes', exact: true })).toBeVisible();
    await expect(auditorTeams.getByRole('button', { name: 'Support', exact: true })).toBeVisible();
  });

  test('la vue semaine navigue par semaine et le détail jour reste complet', async ({ page }) => {
    await login(page, 'collaborateur@tempo.local');
    await page.goto('/calendrier?mois=2026-08&vue=semaine&jour=2026-08-10');

    const nextWeek = page.getByRole('link', { name: 'Semaine suivante' });
    await expect(nextWeek).toHaveAttribute('href', /ancre=2026-08-20/);
    await nextWeek.click();
    await expect(page).toHaveURL(/ancre=2026-08-20/);
    await expect(page.getByRole('link', { name: 'Semaine précédente' })).toBeVisible();

    await page.goto('/calendrier?mois=2026-08&vue=mois&jour=2026-08-17');
    await expect(page.locator('[data-calendar-date="2026-08-17"]')).toHaveAttribute('data-ambience', 'summer');
    await expect(page.getByText('Détail de la journée')).toBeVisible();
    await expect(page.getByRole('heading', { name: /lundi 17 août 2026/i })).toBeVisible();
    await expect(page.getByText('Anniversaire de Léa').first()).toBeVisible();
  });
});
