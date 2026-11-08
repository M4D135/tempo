// R9 — Écrans d'identité commune ajoutés par le lot 4 : écran d'administration,
// compte admin local de développement et formulaire de rattachement du profil.
// Ces parcours n'existaient pas dans la suite E2E : ils vérifient ce qui est
// réellement rendu, y compris l'absence de fuite technique et le refus ACL.
// Organisation isolée, données synthétiques, nettoyage en fin de scénario.
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { hashPassword } from '../../src/server/auth-password';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
test.afterAll(async () => { await client?.end(); });

async function fixture() {
  const run = randomUUID().slice(0, 8);
  const orgId = `identite-commune-${randomUUID()}`;
  const adminId = randomUUID();
  const memberId = randomUUID();
  const adminEmail = `identite-admin-${run}@tempo.test`;
  const memberEmail = `identite-membre-${run}@tempo.test`;
  await client.query('INSERT INTO "Organization" (id,name,slug,"updatedAt") VALUES ($1,$2,$1,NOW())', [orgId, 'Identité commune (vérification)']);
  await client.query(
    'INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,"isSuperAdmin","passwordHash","updatedAt") VALUES ($1,$2,$3,\'Camille\',\'Admin\',\'ADMIN\',true,$4,NOW())',
    [adminId, orgId, adminEmail, await hashPassword(E2E_PASSWORD)],
  );
  await client.query(
    'INSERT INTO "User" (id,"organizationId",email,"firstName","lastName","displayName",role,"passwordHash","updatedAt") VALUES ($1,$2,$3,\'Iris\',\'Martin\',\'Iris Martin\',\'EMPLOYEE\',$4,NOW())',
    [memberId, orgId, memberEmail, await hashPassword(E2E_PASSWORD)],
  );
  const cleanup = async () => {
    await client.query('DELETE FROM "Session" WHERE "userId" IN (SELECT id FROM "User" WHERE "organizationId"=$1)', [orgId]);
    await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "Notification" WHERE "userId" IN (SELECT id FROM "User" WHERE "organizationId"=$1)', [orgId]);
    await client.query('DELETE FROM "User" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "Organization" WHERE id=$1', [orgId]);
  };
  return { orgId, adminId, adminEmail, memberId, memberEmail, cleanup };
}

async function login(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
}

test('l’écran d’identité rend l’état sans exposer de secret ni d’URL technique @mobile', async ({ page }) => {
  const data = await fixture();
  try {
    await login(page, data.adminEmail);
    await page.goto('/admin/identite');
    await expect(page.getByRole('heading', { name: 'Identité commune' })).toBeVisible();
    await expect(page.getByText('Locale — chaque environnement garde ses propres comptes')).toBeVisible();
    await expect(page.getByText('Comptes de l’organisation', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Tester la connexion à l’autorité' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Provisionner le compte admin local' })).toBeVisible();

    // La sonde répond en français utile, sans URL ni nom de variable.
    await page.getByRole('button', { name: 'Tester la connexion à l’autorité' }).click();
    await expect(page.getByRole('status')).toContainText('Aucune autorité commune n’est active');

    // Aucune fuite : ni jeton, ni URL interne, ni nom de variable d'environnement.
    const body = await page.locator('main').innerText();
    expect(body).not.toMatch(/TEMPO_IDENTITY|TEMPO_DEV_ADMIN_PASSWORD|api\/internal|127\.0\.0\.1|Bearer/i);
  } finally {
    await data.cleanup();
  }
});

test('l’écran d’identité est refusé à un compte sans droits d’administration @mobile', async ({ page }) => {
  const data = await fixture();
  try {
    await login(page, data.memberEmail);
    await page.goto('/admin/identite');
    await expect(page.getByRole('heading', { name: 'Identité commune' })).toHaveCount(0);
  } finally {
    await data.cleanup();
  }
});

test('sans secret dédié, le compte admin local n’est pas créé et rien n’est elevé @mobile', async ({ page }) => {
  const data = await fixture();
  try {
    await login(page, data.adminEmail);
    await page.goto('/admin/identite');
    const button = page.getByRole('button', { name: 'Provisionner le compte admin local' });
    await expect(button).toBeVisible();
    await button.click();
    const feedback = page.getByRole('status');
    await expect(feedback).toBeVisible();
    // Message contrôlé en français, nommant l'exploitant et non une variable.
    await expect(feedback).toContainText(/Aucun mot de passe n’est configuré pour le compte admin local/i);
    const body = await feedback.innerText();
    expect(body).not.toMatch(/TEMPO_DEV_ADMIN_PASSWORD|BEGIN|hash|\$2[aby]\$/);

    // Aucun compte admin local n'a été créé dans cette organisation.
    const created = await client.query(
      'SELECT count(*)::int AS n FROM "User" WHERE "organizationId"=$1 AND "identitySource"=$2',
      [data.orgId, 'dev-local'],
    );
    expect(created.rows[0].n).toBe(0);
  } finally {
    await data.cleanup();
  }
});

test('le formulaire de rattachement n’apparaît qu’en mode partagé, jamais en mode local @mobile', async ({ page }) => {
  const data = await fixture();
  try {
    await login(page, data.memberEmail);
    await page.goto('/profil');
    await expect(page.getByRole('heading', { name: /Mon profil|Profil/ })).toBeVisible();
    // Le runtime de test est en mode local : aucune voie de rattachement proposée.
    await expect(page.getByRole('button', { name: /Rattacher/ })).toHaveCount(0);
    await expect(page.getByText('Identité de l’environnement principal', { exact: true })).toHaveCount(0);
  } finally {
    await data.cleanup();
  }
});

test('l’identifiant de l’admin local ne permet aucune connexion sans compte éligible @mobile', async ({ page }) => {
  const data = await fixture();
  try {
    await page.goto('/login');
    await page.getByLabel('Adresse email').fill('admin');
    await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
    await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
    await expect(page.getByText(/Identifiants incorrects|compte/i).first()).toBeVisible();
    await expect(page).toHaveURL(/\/login/);
  } finally {
    await data.cleanup();
  }
});
