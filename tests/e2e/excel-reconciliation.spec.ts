import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import ExcelJS from 'exceljs';
import pg from 'pg';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
test.afterAll(async () => { await client?.end(); });

async function businessSnapshot() {
  return (await client.query(`SELECT
    (SELECT md5(coalesce(string_agg(row_to_json(r)::text, '' ORDER BY id), '')) FROM "LeaveRequest" r) AS requests,
    (SELECT md5(coalesce(string_agg(row_to_json(r)::text, '' ORDER BY id), '')) FROM "LeaveBalanceTransaction" r) AS balances,
    (SELECT count(*)::int FROM "User") AS users`)).rows[0];
}

test('Excel : écarts vérifiables, inconnus signalés et congés inchangés @release @mobile', async ({ page }, testInfo) => {
  const requestId = randomUUID();
  const owner = (await client.query('SELECT id, "organizationId" FROM "User" WHERE email = $1', ['collaborateur@tempo.local'])).rows[0];
  const type = (await client.query('SELECT id FROM "LeaveType" WHERE "organizationId" = $1 AND code = $2', [owner.organizationId, 'CSS'])).rows[0];
  await client.query(`INSERT INTO "LeaveRequest" (id, "organizationId", "userId", "leaveTypeId", "startDate", "endDate", "startPart", "endPart", "chargedQuantity", status, version, "createdAt", "updatedAt")
    VALUES ($1, $2, $3, $4, '2030-04-08', '2030-04-08', 'FULL', 'FULL', 1, 'APPROVED', 1, now(), now())`, [requestId, owner.organizationId, owner.id, type.id]);
  try {
    const before = await businessSnapshot();
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Planning équipe');
    sheet.addRow(['Personne', '08/04/2030', '09/04/2030', '10/04/2030']);
    sheet.addRow(['collaborateur@tempo.local', '', 'ABS', 'CODE INCONNU']);
    sheet.addRow(['personne-non-reconnue@example.invalid', 'ABS', '', '']);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    await page.goto('/login');
    await page.getByLabel('Adresse email').fill('admin@tempo.local');
    await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
    await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
    await page.waitForURL('**/accueil');
    await expect(page.locator('nav a[href*="rapprochement-excel"]')).toHaveCount(0);
    await page.goto('/admin');
    await expect(page.getByRole('link', { name: 'Import utilisateurs (Excel)', exact: false })).toBeVisible();
    await page.getByRole('link', { name: 'Vérifier un ancien planning Excel', exact: false }).click();
    await expect(page).toHaveURL(/\/admin\/rapprochement-excel$/);
    await expect(page.getByRole('heading', { name: 'Vérifier un ancien planning Excel' })).toBeVisible();
    await page.goto('/rapprochement-excel');
    await expect(page).toHaveURL(/\/admin\/rapprochement-excel$/);
    const fileInput = page.getByLabel('Classeur Excel', { exact: false });
    await expect(fileInput).toBeEnabled();
    await fileInput.setInputFiles({ name: 'planning-synthetique.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer });
    await expect(page.getByRole('heading', { name: '2. Vérifier la lecture du planning' })).toBeVisible();
    await page.getByLabel('Du', { exact: true }).fill('2030-04-08');
    await page.getByLabel('Au', { exact: true }).fill('2030-04-10');
    await expect(page.getByRole('button', { name: 'Comparer avec Tempo' })).toBeDisabled();
    await page.getByLabel('J’ai vérifié le format', { exact: false }).check();
    await page.getByRole('button', { name: 'Comparer avec Tempo' }).click();
    await expect(page.getByRole('heading', { name: 'Résultat du rapprochement' })).toBeVisible();
    await expect(page.getByText('1 personne(s) comparée(s)', { exact: false })).toBeVisible();
    await expect(page.getByText('Personne non reconnue dans votre périmètre.', { exact: false })).toBeVisible();
    await expect(page.getByText('cellule non interprétée', { exact: false })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Tempo uniquement', exact: true })).toHaveCount(2);
    await expect(page.getByRole('cell', { name: 'Excel uniquement', exact: true })).toHaveCount(2);
    expect(await businessSnapshot()).toEqual(before);
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Télécharger les écarts (.csv)' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('ecarts-excel-tempo-2030-04-08-2030-04-10.csv');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await page.screenshot({ path: testInfo.outputPath('excel-comparison.png'), fullPage: true });
    // A changed mapping cannot keep an obsolete result or comparison consent.
    await page.getByLabel('Inclure samedis et dimanches').check();
    await expect(page.getByRole('heading', { name: 'Résultat du rapprochement' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Comparer avec Tempo' })).toBeDisabled();
  } finally { await client.query('DELETE FROM "LeaveRequest" WHERE id = $1', [requestId]); }
});

test('Excel administratif : ancien favori redirigé et accès manager refusé @release @mobile', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill('manager@tempo.local');
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
  await expect(page.locator('nav a[href*="rapprochement-excel"]')).toHaveCount(0);
  await page.goto('/rapprochement-excel');
  await expect(page).toHaveURL(/\/(admin|accueil)$/);
  await expect(page.getByLabel('Classeur Excel', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Vérifier un ancien planning Excel', exact: false })).toHaveCount(0);
});
