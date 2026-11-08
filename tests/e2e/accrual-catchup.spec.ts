import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import pg from 'pg';
import { hashPassword } from '../../src/server/auth-password';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  const connectionString = projectDatabaseUrl(testInfo.project.name);
  if (!new URL(connectionString).pathname.endsWith('_test')) throw new Error('Ce parcours exige une base *_test pour nettoyer ses écritures de solde.');
  client = new pg.Client({ connectionString });
  await client.connect();
});
let fixture: { organizationId: string; userId: string; typeId: string } | undefined;
test.afterEach(async () => {
  if (!fixture) return;
  const { organizationId, userId, typeId } = fixture;
    await client.query('BEGIN');
    try {
      await client.query("SET LOCAL tempo.test_cleanup = '1'");
      await client.query('DELETE FROM "LeaveBalanceTransaction" WHERE "accountId" IN (SELECT id FROM "LeaveBalanceAccount" WHERE "userId"=$1)', [userId]);
      await client.query('DELETE FROM "LeaveBalanceAccount" WHERE "userId"=$1', [userId]);
      await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1', [organizationId]);
      await client.query('DELETE FROM "LeavePolicy" WHERE "leaveTypeId"=$1', [typeId]);
      await client.query('DELETE FROM "LeaveType" WHERE id=$1', [typeId]);
      await client.query('DELETE FROM "User" WHERE id=$1', [userId]);
      await client.query('DELETE FROM "Organization" WHERE id=$1', [organizationId]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
  fixture = undefined;
});
test.afterAll(async () => { await client?.end(); });

async function createFixture() {
  const organizationId = `catchup-browser-${randomUUID()}`;
  const userId = randomUUID(), typeId = randomUUID(), policyId = randomUUID();
  const email = `${userId}@test.local`;
  fixture = { organizationId, userId, typeId };
    await client.query('INSERT INTO "Organization" (id,name,slug,"updatedAt") VALUES ($1,\'Acquisition synthétique\',$1,NOW())', [organizationId]);
    await client.query('INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,"passwordHash","updatedAt") VALUES ($1,$2,$3,\'Camille\',\'Acquisition\',\'ADMIN\',$4,NOW())', [userId, organizationId, email, await hashPassword(E2E_PASSWORD)]);
    await client.query('INSERT INTO "LeaveType" (id,"organizationId",code,label) VALUES ($1,$2,\'CATCHUP\',\'Congé de test\')', [typeId, organizationId]);
    await client.query('INSERT INTO "LeavePolicy" (id,"leaveTypeId",name,"accrualRate") VALUES ($1,$2,\'Taux de test\',2.5)', [policyId, typeId]);
  return { organizationId, userId, typeId, email };
}

test('rattrapage prévisualisé, confirmé au clavier et rejoué sans doublon @release @mobile', async ({ page }, testInfo) => {
  const { userId, typeId, email } = await createFixture();
  const year = new Date().getUTCFullYear() - 1;
    await page.goto('/login', { timeout: 15_000 });
    await page.getByLabel('Adresse email').fill(email);
    await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
    await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
    await page.waitForURL('**/accueil');
    await page.goto('/admin/periode-conges');
    // Une proposition de période refusée ne doit pas survivre visuellement
    // au verrouillage déclenché par les acquisitions de l'autre formulaire.
    await page.getByLabel('Mois de début commun').selectOption('2');
    await page.getByLabel('Jour de début commun').fill('29');
    await page.getByRole('checkbox', { name: /Je confirme ce début commun/ }).check();
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: '29 février' })).toBeVisible();
    const form = page.getByRole('region', { name: 'Rattrapage des acquisitions', exact: true });
    await form.getByLabel('Premier mois', { exact: true }).fill(`${year - 1}-12`);
    await form.getByLabel('Dernier mois', { exact: true }).fill(`${year}-01`);
    await form.getByRole('combobox', { name: 'Personne', exact: true }).selectOption(userId);
    await form.getByRole('combobox', { name: 'Type de congé', exact: true }).selectOption(typeId);
    await form.getByRole('button', { name: 'Calculer l’aperçu', exact: true }).click();
    await expect(form.getByRole('status')).toContainText('2 acquisition(s) à créditer, soit 5 jour(s)');
    expect((await client.query('SELECT count(*)::int AS n FROM "LeaveBalanceAccount" WHERE "userId"=$1', [userId])).rows[0].n).toBe(0);
    const confirm = form.getByRole('button', { name: 'Confirmer le rattrapage', exact: true });
    await expect(confirm).toBeDisabled();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await form.screenshot({ path: testInfo.outputPath('accrual-preview.png') });
    await form.getByRole('checkbox', { name: /J’ai vérifié les droits/ }).check();
    await confirm.focus();
    await page.keyboard.press('Enter');
    await expect(form).toContainText('2 acquisition(s) ajoutée(s), 0 déjà acquise(s), 0 exclue(s), 0 en échec');
    await expect(page.getByLabel('Mois de début commun')).toBeDisabled();
    await expect(page.getByLabel('Mois de début commun')).toHaveValue('1');
    await expect(page.getByLabel('Jour de début commun')).toHaveValue('1');
    await page.getByLabel('Alerte sans congé (mois)').fill('6');
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    await expect(page.getByText('Réglage enregistré.', { exact: true })).toBeVisible();
    expect((await client.query('SELECT count(*)::int AS n, sum(t.quantity)::float AS total FROM "LeaveBalanceTransaction" t JOIN "LeaveBalanceAccount" a ON a.id=t."accountId" WHERE a."userId"=$1 AND a."leaveTypeId"=$2', [userId, typeId])).rows[0]).toEqual({ n: 2, total: 5 });
    await form.getByRole('button', { name: 'Calculer l’aperçu', exact: true }).click();
    await expect(form.getByRole('status')).toContainText('0 acquisition(s) à créditer, soit 0 jour(s). 2 déjà acquise(s)');
    await expect(confirm).toHaveCount(0);

});

test('période commune confirmée avant acquisition, bornes conservées ensuite @release @mobile', async ({ page }) => {
  const { organizationId, userId, typeId, email } = await createFixture();
  const year = new Date().getUTCFullYear() - 1;
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
  await page.goto('/admin/periode-conges');
  const month = page.getByLabel('Mois de début commun');
  const day = page.getByLabel('Jour de début commun');
  const confirmation = page.getByRole('checkbox', { name: /Je confirme ce début commun/ });
  await month.selectOption('2');
  await day.fill('29');
  await confirmation.check();
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: '29 février' })).toBeVisible();
  await expect(month).toHaveValue('2');
  await expect(day).toHaveValue('29');
  await month.selectOption('4');
  await day.fill('15');
  await confirmation.uncheck();
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Confirmez la période commune' })).toBeVisible();
  await confirmation.check();
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Réglage enregistré.', { exact: true })).toBeVisible();
  const settings = (await client.query('SELECT settings FROM "Organization" WHERE id=$1', [organizationId])).rows[0].settings;
  expect(settings.leavePeriod).toEqual({ startMonth: 4, startDay: 15 });

  const catchup = page.getByRole('region', { name: 'Rattrapage des acquisitions', exact: true });
  await catchup.getByLabel('Premier mois', { exact: true }).fill(`${year}-03`);
  await catchup.getByLabel('Dernier mois', { exact: true }).fill(`${year}-05`);
  await catchup.getByRole('combobox', { name: 'Personne', exact: true }).selectOption(userId);
  await catchup.getByRole('combobox', { name: 'Type de congé', exact: true }).selectOption(typeId);
  await catchup.getByRole('button', { name: 'Calculer l’aperçu', exact: true }).click();
  await expect(catchup.getByRole('status')).toContainText('3 acquisition(s) à créditer, soit 7,5 jour(s)');
  expect((await client.query('SELECT count(*)::int AS n FROM "LeaveBalanceAccount" WHERE "userId"=$1', [userId])).rows[0].n).toBe(0);
  await catchup.getByRole('checkbox', { name: /J’ai vérifié les droits/ }).check();
  await catchup.getByRole('button', { name: 'Confirmer le rattrapage', exact: true }).click();
  await expect(catchup).toContainText('3 acquisition(s) ajoutée(s)');
  const accounts = (await client.query('SELECT a."periodStart", a."periodEnd", sum(t.quantity)::float AS total FROM "LeaveBalanceAccount" a JOIN "LeaveBalanceTransaction" t ON t."accountId"=a.id WHERE a."userId"=$1 GROUP BY a.id ORDER BY a."periodStart"', [userId])).rows;
  expect(accounts).toEqual([
    { periodStart: `${year - 1}-04-15`, periodEnd: `${year}-04-14`, total: 5 },
    { periodStart: `${year}-04-15`, periodEnd: `${year + 1}-04-14`, total: 2.5 },
  ]);
  await page.reload();
  await expect(month).toBeDisabled();
  await expect(day).toHaveAttribute('readonly', '');
  await expect(page.getByText('Des comptes ou clôtures existent', { exact: false })).toBeVisible();
  await page.getByLabel('Alerte sans congé (mois)').fill('6');
  await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(page.getByText('Réglage enregistré.', { exact: true })).toBeVisible();
  await expect(month).toHaveValue('4');
  await expect(day).toHaveValue('15');
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});
