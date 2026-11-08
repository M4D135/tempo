import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { hashPassword } from '../../src/server/auth-password';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  const connectionString = projectDatabaseUrl(testInfo.project.name);
  if (!new URL(connectionString).pathname.endsWith('_test')) throw new Error('Ce parcours exige une base *_test.');
  client = new pg.Client({ connectionString });
  await client.connect();
});
let organizationId: string | undefined;
test.afterEach(async () => {
  if (!organizationId) return;
  await client.query('DELETE FROM "DepartureOrderEntry" WHERE "orderId" IN (SELECT id FROM "DepartureOrder" WHERE "organizationId"=$1)', [organizationId]);
  await client.query('DELETE FROM "DepartureOrder" WHERE "organizationId"=$1', [organizationId]);
  await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1', [organizationId]);
  await client.query('DELETE FROM "LeaveRequest" WHERE "organizationId"=$1', [organizationId]);
  await client.query('DELETE FROM "LeaveType" WHERE "organizationId"=$1', [organizationId]);
  await client.query('DELETE FROM "Session" WHERE "userId" IN (SELECT id FROM "User" WHERE "organizationId"=$1)', [organizationId]);
  await client.query('DELETE FROM "User" WHERE "organizationId"=$1', [organizationId]);
  await client.query('DELETE FROM "Team" WHERE "organizationId"=$1', [organizationId]);
  await client.query('DELETE FROM "Organization" WHERE id=$1', [organizationId]);
  organizationId = undefined;
});
test.afterAll(async () => { await client?.end(); });

const DEFINED = { departureOrder: { regime: 'LEGAL_DEFAULT', reference: null, validatedById: null, validatedAt: '2026-10-01T08:00:00.000Z' } };

async function setUp(page: Page, leaveRules: object | null) {
  organizationId = `departure-browser-${randomUUID()}`;
  const adminId = randomUUID(), employeeId = randomUUID(), teamId = randomUUID(), typeId = randomUUID(), requestId = randomUUID();
  const email = `${adminId}@test.local`;
  await client.query('INSERT INTO "Organization" (id,name,slug,settings,"updatedAt") VALUES ($1,\'Départs synthétiques\',$1,$2,NOW())',
    [organizationId, JSON.stringify(leaveRules ? { leaveRules } : {})]);
  await client.query('INSERT INTO "Team" (id,"organizationId",name) VALUES ($1,$2,\'Accueil synthétique\')', [teamId, organizationId]);
  await client.query('INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,"passwordHash","updatedAt") VALUES ($1,$2,$3,\'Camille\',\'Décision\',\'ADMIN\',$4,NOW())',
    [adminId, organizationId, email, await hashPassword(E2E_PASSWORD)]);
  await client.query('INSERT INTO "User" (id,"organizationId",email,"firstName","lastName","primaryTeamId","updatedAt") VALUES ($1,$2,$3,\'Alex\',\'Départ\',$4,NOW())',
    [employeeId, organizationId, `${employeeId}@test.local`, teamId]);
  await client.query('INSERT INTO "LeaveType" (id,"organizationId",code,label,"requiresBalance") VALUES ($1,$2,\'DEPART\',\'Congé de test\',false)', [typeId, organizationId]);
  await client.query('INSERT INTO "LeaveRequest" (id,"organizationId","userId","leaveTypeId","startDate","endDate","chargedQuantity",status,"updatedAt") VALUES ($1,$2,$3,$4,\'2027-07-05\',\'2027-07-09\',5,\'APPROVED\',NOW())',
    [requestId, organizationId, employeeId, typeId]);
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
  return { adminId, requestId };
}

test('sans régime défini, aucune décision ne peut être créée @release @mobile', async ({ page }) => {
  await setUp(page, null);
  await page.goto('/admin/ordre-departs');
  await expect(page.getByText('Le régime de l’ordre des départs n’est pas défini.', { exact: false })).toBeVisible();
  await expect(page.getByRole('link', { name: /Définissez-le dans Règles de congés applicables/ })).toHaveAttribute('href', '/admin/regles-conges');
  await expect(page.getByRole('button', { name: 'Créer la décision' })).toHaveCount(0);
  await expect(page.getByText('Aucune décision', { exact: true })).toBeVisible();
});

test('décision humaine consignée, publiée et information déclarée sans toucher aux demandes @release @mobile', async ({ page }) => {
  const { adminId, requestId } = await setUp(page, DEFINED);
  await page.goto('/admin/ordre-departs');

  // Refus serveur : période absente, saisie conservée.
  await page.getByLabel('Critères appliqués').fill('Roulement annuel décidé par la direction');
  await page.getByRole('button', { name: 'Créer la décision', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Vérifiez l’équipe, la période' })).toBeVisible();
  await expect(page.getByLabel('Critères appliqués')).toHaveValue('Roulement annuel décidé par la direction');

  await page.getByLabel('Début de période').fill('2027-07-01');
  await page.getByLabel('Fin de période').fill('2027-08-31');
  await page.getByRole('button', { name: 'Créer la décision', exact: true }).click();
  await expect(page.getByText('Décision créée en brouillon.', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Accueil synthétique' }).click();
  await page.waitForURL('**/admin/ordre-departs/*');

  await page.getByRole('checkbox', { name: /Alex Départ/ }).check();
  await page.getByLabel('Position de Alex Départ').fill('1');
  await page.getByRole('button', { name: 'Enregistrer l’ordre', exact: true }).click();
  await expect(page.getByText('Ordre enregistré.', { exact: true })).toBeVisible();

  const publish = page.getByRole('button', { name: 'Publier', exact: true });
  await publish.click();
  await expect(page.getByRole('alert').filter({ hasText: 'Confirmez la publication' })).toBeVisible();
  await page.getByRole('checkbox', { name: /Je confirme publier cette décision/ }).check();
  await page.getByRole('button', { name: 'Publier', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Information individuelle' })).toBeVisible();

  const informed = page.getByLabel('Information individuelle donnée le à Alex Départ');
  await informed.fill('2099-01-01');
  await page.getByRole('button', { name: 'Enregistrer l’information', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'pas dans le futur' })).toBeVisible();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date());
  await page.getByLabel('Information individuelle donnée le à Alex Départ').fill(today);
  await page.getByRole('button', { name: 'Enregistrer l’information', exact: true }).click();
  await expect(page.getByText('sans preuve de réception', { exact: false })).toBeVisible();

  const order = (await client.query('SELECT status, "publishedById", "rulesSnapshot" FROM "DepartureOrder" WHERE "organizationId"=$1', [organizationId])).rows;
  expect(order).toHaveLength(1);
  expect(order[0]).toMatchObject({ status: 'PUBLISHED', publishedById: adminId, rulesSnapshot: { departureOrder: { regime: 'LEGAL_DEFAULT' } } });
  const entries = (await client.query('SELECT position, "informedOn", "informedById" FROM "DepartureOrderEntry" WHERE "leaveRequestId"=$1', [requestId])).rows;
  expect(entries).toEqual([{ position: 1, informedOn: today, informedById: adminId }]);
  const request = (await client.query('SELECT status, "startDate", "endDate" FROM "LeaveRequest" WHERE id=$1', [requestId])).rows[0];
  expect(request).toEqual({ status: 'APPROVED', startDate: '2027-07-05', endDate: '2027-07-09' });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);

  await page.getByRole('checkbox', { name: /Je confirme l’archivage/ }).check();
  await page.getByRole('button', { name: 'Archiver', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ordre consigné' })).toBeVisible();
  await expect(page.getByText(/1\. Alex Départ/)).toBeVisible();
});
