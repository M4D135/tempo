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

async function cleanup(id: string) {
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL tempo.test_cleanup = '1'");
    await client.query('DELETE FROM "LeaveBalanceTransaction" WHERE "accountId" IN (SELECT id FROM "LeaveBalanceAccount" WHERE "userId" IN (SELECT id FROM "User" WHERE "organizationId"=$1))', [id]);
    await client.query('DELETE FROM "LeaveEntitlementCase" WHERE "organizationId"=$1', [id]);
    await client.query('DELETE FROM "LeaveBalanceAccount" WHERE "userId" IN (SELECT id FROM "User" WHERE "organizationId"=$1)', [id]);
    await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1', [id]);
    await client.query('DELETE FROM "Notification" WHERE "userId" IN (SELECT id FROM "User" WHERE "organizationId"=$1)', [id]);
    await client.query('DELETE FROM "EmailOutbox" WHERE "organizationId"=$1', [id]);
    await client.query('DELETE FROM "LeavePolicy" WHERE "leaveTypeId" IN (SELECT id FROM "LeaveType" WHERE "organizationId"=$1)', [id]);
    await client.query('DELETE FROM "LeaveType" WHERE "organizationId"=$1', [id]);
    await client.query('DELETE FROM "Session" WHERE "userId" IN (SELECT id FROM "User" WHERE "organizationId"=$1)', [id]);
    await client.query('DELETE FROM "UserAclRole" WHERE "userId" IN (SELECT id FROM "User" WHERE "organizationId"=$1)', [id]);
    await client.query('DELETE FROM "User" WHERE "organizationId"=$1', [id]);
    await client.query('DELETE FROM "AclRole" WHERE "organizationId"=$1', [id]);
    await client.query('DELETE FROM "Organization" WHERE id=$1', [id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

test.afterEach(async () => {
  if (!organizationId) return;
  await cleanup(organizationId);
  organizationId = undefined;
});
test.afterAll(async () => { await client?.end(); });

async function setUp(page: Page) {
  organizationId = `droits-browser-${randomUUID()}`;
  const adminId = randomUUID();
  const employeeId = randomUUID();
  const typeId = randomUUID();
  const policyId = randomUUID();
  const accountId = randomUUID();
  const transactionId = randomUUID();
  const roleId = randomUUID();
  const email = `${adminId}@test.local`;
  const currentYear = new Date().getFullYear();
  const currentYearStart = `${currentYear}-01-01`;
  const currentYearEnd = `${currentYear}-12-31`;
  const leaveRules = {
    leaveRules: {
      sickCarryover: { regime: 'NOT_DEFINED', reference: null, validatedById: null, validatedAt: null },
      splitting: { regime: 'LEGAL_DEFAULT', reference: null, validatedById: null, validatedAt: '2026-10-01T08:00:00.000Z' },
      departureOrder: { regime: 'NOT_DEFINED', reference: null, validatedById: null, validatedAt: null },
      dayUnit: 'OUVRABLES',
      dayUnitValidatedById: null,
      dayUnitValidatedAt: null,
    },
  };
  await client.query('INSERT INTO "Organization" (id,name,slug,settings,"updatedAt") VALUES ($1,\'Droits synthétiques\',$1,$2,NOW())', [organizationId, JSON.stringify(leaveRules)]);
  await client.query('INSERT INTO "AclRole" (id,"organizationId",name,permissions,kind,level,"isSystem","sortOrder","updatedAt") VALUES ($1,$2,\'Administration\',\'["leaveentitlement.manage","leaveentitlement.decide","leaverules.manage"]\',\'APP\',0,false,100,NOW())', [roleId, organizationId]);
  await client.query('INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,"passwordHash","updatedAt") VALUES ($1,$2,$3,\'Camille\',\'Décision\',\'ADMIN\',$4,NOW())', [adminId, organizationId, email, await hashPassword(E2E_PASSWORD)]);
  await client.query('INSERT INTO "User" (id,"organizationId",email,"firstName","lastName","updatedAt") VALUES ($1,$2,$3,\'Alex\',\'Fraction\',NOW())', [employeeId, organizationId, `${employeeId}@test.local`]);
  await client.query('INSERT INTO "UserAclRole" (id,"userId","roleId") VALUES ($1,$2,$3)', [randomUUID(), adminId, roleId]);
  await client.query('INSERT INTO "LeaveType" (id,"organizationId",code,label,"requiresBalance",active,"sortOrder") VALUES ($1,$2,\'DROITS\',\'Congé de test\',true,true,0)', [typeId, organizationId]);
  await client.query('INSERT INTO "LeavePolicy" (id,"leaveTypeId",name,"balanceRequired","allowNegative","negativeLimit","reserveOnSubmit","minimumNoticeDays",active) VALUES ($1,$2,\'Politique\',true,false,0,true,0,true)', [policyId, typeId]);
  await client.query('INSERT INTO "LeaveBalanceAccount" (id,"userId","leaveTypeId","periodStart","periodEnd",locked,frozen,"createdAt") VALUES ($1,$2,$3,$4,$5,false,false,NOW())', [accountId, employeeId, typeId, currentYearStart, currentYearEnd]);
  await client.query('INSERT INTO "LeaveBalanceTransaction" (id,"accountId",type,quantity,"effectiveDate",reason,"createdAt") VALUES ($1,$2,\'ALLOCATION\',10,$3,\'Allocation e2e\',NOW())', [transactionId, accountId, currentYearStart]);
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
  return { employeeId, typeId, currentYearStart };
}

test('dossier de fractionnement ouvert, aperçu, crédit confirmé @release @mobile', async ({ page }) => {
  const { employeeId, typeId, currentYearStart } = await setUp(page);
  await page.goto('/admin/droits');
  await page.getByLabel('Personne concernée').selectOption(employeeId);
  await page.getByLabel('Type de congé suivi en solde').selectOption(typeId);
  await page.getByLabel('Nature du dossier').selectOption('SPLITTING');
  await page.getByLabel('Exercice d’origine').selectOption(currentYearStart);
  await page.getByLabel('Quantité', { exact: true }).fill('2');
  await page.getByLabel('Justification de la quantité').fill('Décompte établi par l’organisation');
  await page.getByRole('button', { name: 'Ouvrir le dossier', exact: true }).click();
  await expect(page.getByText('Dossier ouvert.', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Alex Fraction' }).click();
  await expect(page.getByText('Crédit prévu sur l’exercice', { exact: false })).toBeVisible();
  await expect(page.getByText('solde disponible 10 → 12', { exact: false })).toBeVisible();
  await page.getByRole('radio', { name: 'Créditer' }).check();
  await page.getByRole('button', { name: 'Enregistrer la décision', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Confirmez la décision' })).toBeVisible();
  await page.getByRole('checkbox', { name: 'Je confirme la décision' }).check();
  await page.getByRole('button', { name: 'Enregistrer la décision', exact: true }).click();
  // Le dossier passe à « Crédité » : le récapitulatif montre le résultat effectivement appliqué.
  await expect(page.getByText('Statut : Crédité', { exact: true })).toBeVisible();
  const caseRows = await client.query('SELECT id FROM "LeaveEntitlementCase" WHERE "organizationId"=$1', [organizationId]);
  expect(caseRows.rows).toHaveLength(1);
  const ledger = await client.query('SELECT type, quantity, "sourceKey" FROM "LeaveBalanceTransaction" WHERE "sourceKey"=$1', [`leave-entitlement:${caseRows.rows[0].id}:credit`]);
  expect(ledger.rows).toHaveLength(1);
  expect(ledger.rows[0]).toMatchObject({ type: 'ADJUSTMENT', quantity: '2.00' });
  // Le résultat effectivement appliqué est lisible, et aucune nouvelle décision n’est proposée.
  await expect(page.getByText(/Exercice crédité/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Enregistrer la décision', exact: true })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});
