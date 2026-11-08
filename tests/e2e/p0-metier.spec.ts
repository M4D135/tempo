import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import {
  E2E_PASSWORD as PASSWORD,
  projectDatabaseUrl,
} from './environment';

async function login(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(PASSWORD);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await page.waitForURL('**/accueil');
}

test.describe('Spec 03 — raccourcissement', () => {
  test('collaborateur raccourcit une absence, manager applique', async ({ page }, testInfo) => {
    // 1. Collaborateur : ouvrir la demande approuvée et demander un raccourcissement
    await login(page, 'collaborateur@tempo.local');
    await page.goto('/mes-conges');

    // Cliquer sur la première demande avec badge « Pré-validée »
    await page.locator('a:has(span:text-is("Pré-validée"))').first().click();
    await page.waitForURL('**/demandes/**');
    const requestId = page.url().split('/').pop()!;

    // Vérifier le bouton Raccourcir
    await expect(page.getByRole('button', { name: 'Raccourcir' })).toBeVisible();
    await page.getByRole('button', { name: 'Raccourcir' }).click();

    // Lire le min du champ date (== date de début) et l'utiliser comme nouvelle fin
    const dateInput = page.locator('input[type="date"]');
    const minDate = await dateInput.getAttribute('min');
    expect(minDate).toBeTruthy();
    await dateInput.fill(minDate!);

    // Soumettre
    await page.getByRole('button', { name: 'Demander le raccourcissement' }).click();
    await expect(page.getByText('Raccourcissement demandé').first()).toBeVisible({ timeout: 10_000 });

    // 2. Manager : valider le raccourcissement
    await page.context().clearCookies();
    await login(page, 'manager@tempo.local');
    await page.goto('/validations');

    // File de décisions : la ligne de cette demande, de type raccourcissement
    const shorteningLink = page.locator(`a[href="/validations/${requestId}"]`);
    await expect(shorteningLink).toContainText('Raccourcissement');
    await shorteningLink.click();
    await page.waitForURL('**/validations/**');

    // Carte de raccourcissement + décision
    await expect(page.getByText('Raccourcissement demandé').first()).toBeVisible();
    await expect(page.getByText('Nouvelle fin').first()).toBeVisible();

    // Appliquer
    await page.getByRole('button', { name: 'Appliquer le raccourcissement' }).click();
    await page.waitForURL('**/validations');
    // Vérifier retour à la liste (pas d'erreur)
    await expect(page.getByText(/Rien à traiter|décisions? en attente/).first()).toBeVisible();

    // L'ancienne consommation doit être restituée, puis remplacée par la
    // consommation correspondant exactement à la durée raccourcie.
    const client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
    await client.connect();
    try {
      const result = await client.query<{
        charged: string;
        ledger: string;
      }>(
        `SELECT r."chargedQuantity"::text AS charged,
                COALESCE(SUM(t.quantity), 0)::text AS ledger
         FROM "LeaveRequest" r
         LEFT JOIN "LeaveBalanceTransaction" t
           ON t."requestId" = r.id
          AND t.type IN ('CONSUMPTION', 'RESTITUTION')
         WHERE r.id = $1
         GROUP BY r.id`,
        [requestId],
      );
      expect(Number(result.rows[0].ledger)).toBe(-Number(result.rows[0].charged));
    } finally {
      await client.end();
    }
  });
});

test.describe('Spec 01 — clôture annuelle', () => {
  test('admin consulte l’aperçu d’une année avec données', async ({ page }) => {
    await login(page, 'admin@tempo.local');
    // L'année courante a des comptes avec soldes dans le seed
    const currentYear = new Date().getFullYear();
    await page.goto(`/admin/cloture?annee=${currentYear}`);

    await page.getByRole('button', { name: 'Calculer l’aperçu' }).click();
    // Le tableau dry-run doit apparaître avec au moins une ligne
    await expect(page.getByText('Reporté').first()).toBeVisible();
    // L'année courante n'est pas terminée : mention de projection visible
    await expect(page.getByText('Projection : l’année n’est pas terminée')).toBeVisible();
    // Exécution non proposée pour l'année en cours
    await expect(page.getByRole('button', { name: new RegExp(`Lancer la clôture ${currentYear}`) })).toHaveCount(0);
    await expect(page.getByText(`L’année ${currentYear} n’est pas terminée`)).toBeVisible();
    await expect(page.getByText(/compte.*concern/).first()).toBeVisible();
  });

  test('admin exécute la clôture pour une année sans comptes', async ({ page }) => {
    await login(page, 'admin@tempo.local');
    // N−2 est proposée, terminée et sans compte dans le seed → run vide mais COMPLETED
    const prevYear = new Date().getFullYear() - 2;
    await page.goto(`/admin/cloture?annee=${prevYear}`);

    const runBtn = page.getByRole('button', { name: new RegExp(`Lancer la clôture ${prevYear}`) });
    if (await runBtn.isEnabled().catch(() => false)) {
      await runBtn.click();
      await page.getByRole('button', { name: 'Confirmer la clôture' }).click();
      await expect(page.getByText(new RegExp(`Clôture ${prevYear} terminée`)).first()).toBeVisible({ timeout: 15_000 });
    } else {
      // Déjà clôturée par une exécution précédente
      await expect(page.getByText('Clôturée').first()).toBeVisible();
    }
  });
});

test.describe('Spec 02 — offboarding', () => {
  test('admin désactive le compte d’Antoine, puis le réactive', async ({ page }) => {
    await login(page, 'admin@tempo.local');
    await page.goto('/admin/utilisateurs');

    // Ouvrir le formulaire de Antoine Leroy
    // Barre de recherche pour le trouver rapidement
    await page.getByPlaceholder('Rechercher').fill('Antoine');
    await page.getByText('Antoine Leroy').first().click();
    await page.waitForTimeout(300); // laisser le state React s'initialiser

    // Cliquer sur « Désactiver… »
    await page.getByRole('button', { name: 'Désactiver…' }).click();
    await expect(page.getByText('Effets de la désactivation').first()).toBeVisible();

    // Cocher la confirmation et soumettre
    await page.getByRole('checkbox', { name: 'Je confirme la désactivation' }).check();
    await page.getByRole('button', { name: 'Désactiver', exact: true }).click();
    await expect(page.getByText('Désactivé').first()).toBeVisible({ timeout: 10_000 });

    // Réactiver pour remettre l'état initial
    // Fermer le panneau d'édition avant de rouvrir avec les données fraîches
    await page.getByRole('button', { name: 'Fermer', exact: true }).click();
    await page.getByText('Antoine Leroy').first().click();
    await page.waitForTimeout(300);
    await page.getByRole('button', { name: 'Réactiver' }).click();
    await expect(page.getByText('Désactivé')).toHaveCount(0);
  });
});
