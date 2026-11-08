// Préparation non destructive seulement. Exécuter une fois désarmée, puis une
// fois avec TEMPO_RESET_ENABLED=1 et une release de test explicite.
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { hashPassword } from '../../src/server/auth-password';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

// Les codes à usage unique et mots de passe ne doivent pas se retrouver dans
// les captures ou les corps réseau enregistrés, même pour ces fixtures privées.
test.use({ trace: 'off', video: 'off', screenshot: 'off' });
let client: pg.Client;
const userIds: string[] = [];

test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
test.afterEach(async () => {
  if (!userIds.length) return;
  // Pas de reset, pas de TRUNCATE, aucune ligne d’un autre scénario supprimée.
  // The append-only request journal survives fixture cleanup; only cancel unused preparations.
  await client.query(`UPDATE "EnvironmentResetRequest" SET status='cancelled' WHERE "actorId"=ANY($1::text[]) AND status='prepared'`, [userIds]);
  await client.query('DELETE FROM "Session" WHERE "userId"=ANY($1::text[])', [userIds]);
  await client.query('DELETE FROM "AuditEvent" WHERE "actorId"=ANY($1::text[])', [userIds]);
  await client.query('DELETE FROM "Notification" WHERE "userId"=ANY($1::text[])', [userIds]);
  await client.query('DELETE FROM "User" WHERE id=ANY($1::text[])', [userIds]);
  userIds.length = 0;
});
test.afterAll(async () => { await client.end(); });

async function fixture(superAdmin: boolean) {
  // L’outil refuse plusieurs organisations : réutiliser le tenant seed du
  // projet navigateur, sans modifier sa configuration ni ses comptes.
  const orgs = await client.query('SELECT id FROM "Organization" ORDER BY id');
  expect(orgs.rowCount).toBe(1);
  const organizationId = orgs.rows[0].id as string;
  const id = randomUUID(), email = `reset-browser-${id}@example.test`;
  await client.query(`INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,"isSuperAdmin","passwordHash","updatedAt")
    VALUES ($1,$2,$3,'Camille','Maintenance','ADMIN',$4,$5,NOW())`,
  [id, organizationId, email, superAdmin, await hashPassword(E2E_PASSWORD)]);
  userIds.push(id);
  return { id, email };
}
async function login(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
}

test('la préparation de remise à zéro refuse un admin non super-administrateur @release @mobile', async ({ page }) => {
  const user = await fixture(false);
  await login(page, user.email);
  await page.goto('/admin/systeme');
  await expect(page).toHaveURL(/\/accueil/);
  await expect(page.getByRole('heading', { name: 'Remise à zéro de l’environnement', exact: true })).toHaveCount(0);
  const requests = await client.query('SELECT count(*)::int AS n FROM "EnvironmentResetRequest" WHERE "actorId"=$1', [user.id]);
  expect(requests.rows[0].n).toBe(0);
});

test('la préparation est désarmée par défaut, ou exige confirmation et code opérateur sans effacer @release @mobile', async ({ page }, testInfo) => {
  const user = await fixture(true);
  const armed = process.env.TEMPO_RESET_ENABLED === '1';
  testInfo.annotations.push({ type: 'reset-mode', description: armed ? 'armed-preparation-only' : 'disarmed' });
  await login(page, user.email);
  await page.goto('/admin');
  await page.getByRole('link', { name: 'Remise à zéro de l’environnement', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Remise à zéro de l’environnement', exact: true })).toBeVisible();
  await expect(page.getByText('Cette préparation n’efface aucune donnée.', { exact: false })).toBeVisible();
  await expect(page.locator('dd').filter({ hasText: user.email })).toBeVisible();
  const button = page.getByRole('button', { name: 'Préparer la remise à zéro', exact: true });
  const before = await client.query('SELECT count(*)::int AS n FROM "User"');

  if (!armed) {
    await expect(button).toBeDisabled();
    await expect(page.getByText('La préparation est désarmée par l’exploitant.')).toBeVisible();
  } else {
    await expect(button).toBeEnabled();
    const target = page.getByText('Cible à recopier :', { exact: false }).locator('strong');
    const confirmation = (await target.innerText()).trim();
    await page.getByLabel('Recopiez exactement la cible affichée').fill('cible-incorrecte');
    await page.getByLabel('Votre mot de passe actuel').fill(E2E_PASSWORD);
    await button.click();
    await expect(page.getByText('La confirmation ne correspond pas à la cible.')).toBeVisible();
    await expect(page.getByLabel('Votre mot de passe actuel')).toHaveValue('');

    await page.getByLabel('Recopiez exactement la cible affichée').fill(confirmation);
    await page.getByLabel('Votre mot de passe actuel').fill(E2E_PASSWORD);
    await button.click();
    await expect(page.getByRole('heading', { name: 'Autorisation à transmettre à l’opérateur' })).toBeVisible();
    // Ne jamais extraire ou imprimer le nonce lui-même dans le rapport de test.
    expect(await page.getByLabel('Code à usage unique').evaluate((input) => (input as HTMLInputElement).value.length >= 40)).toBe(true);
    await expect(page.getByLabel('Votre mot de passe actuel')).toHaveValue('');
    expect(await page.evaluate(() => location.search.length)).toBe(0);
    expect(await page.evaluate(() => {
      const code = (document.querySelector('#reset-nonce') as HTMLInputElement).value;
      return !location.href.includes(code) && [localStorage, sessionStorage].every((storage) =>
        Array.from({ length: storage.length }, (_, index) => storage.getItem(storage.key(index)!) || '').every((value) => !value.includes(code)));
    })).toBe(true);
    await page.getByRole('button', { name: 'Annuler cette autorisation', exact: true }).click();
    await expect(page.getByText('Autorisation annulée.', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Code à usage unique')).toHaveCount(0);
    await expect(button).toBeEnabled();
    const states = await client.query('SELECT status FROM "EnvironmentResetRequest" WHERE "actorId"=$1', [user.id]);
    expect(states.rows.map((row) => row.status)).toEqual(['cancelled']);
    await page.reload();
    await expect(page.getByLabel('Code à usage unique')).toHaveCount(0);
  }
  const after = await client.query('SELECT count(*)::int AS n FROM "User"');
  expect(after.rows[0].n).toBe(before.rows[0].n);
  const destructive = await client.query('SELECT count(*)::int AS n FROM "EnvironmentResetRequest" WHERE "actorId"=$1 AND status IN ($2,$3)', [user.id, 'database_reset_uploads_pending', 'completed']);
  expect(destructive.rows[0].n).toBe(0);
});
