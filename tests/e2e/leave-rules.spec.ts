import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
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
let fixture: { organizationId: string; userId: string } | undefined;
test.afterEach(async () => {
  if (!fixture) return;
  const { organizationId, userId } = fixture;
  await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1', [organizationId]);
  await client.query('DELETE FROM "Session" WHERE "userId"=$1', [userId]);
  await client.query('DELETE FROM "User" WHERE id=$1', [userId]);
  await client.query('DELETE FROM "Organization" WHERE id=$1', [organizationId]);
  fixture = undefined;
});
test.afterAll(async () => { await client?.end(); });

async function signIn(page: import('@playwright/test').Page) {
  const organizationId = `leave-rules-browser-${randomUUID()}`;
  const userId = randomUUID();
  const email = `${userId}@test.local`;
  fixture = { organizationId, userId };
  await client.query('INSERT INTO "Organization" (id,name,slug,settings,"updatedAt") VALUES ($1,\'Règles synthétiques\',$1,$2,NOW())',
    [organizationId, JSON.stringify({ leavePeriod: { startMonth: 4, startDay: 1 } })]);
  await client.query('INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,"passwordHash","updatedAt") VALUES ($1,$2,$3,\'Camille\',\'Règles\',\'ADMIN\',$4,NOW())',
    [userId, organizationId, email, await hashPassword(E2E_PASSWORD)]);
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
  return { organizationId, userId };
}

test('règles choisies explicitement, refus conservant la saisie, validation posée par le serveur @release @mobile', async ({ page }) => {
  const { organizationId, userId } = await signIn(page);
  await page.goto('/admin/regles-conges');
  await expect(page.getByRole('heading', { name: 'Règles de congés applicables' })).toBeVisible();
  await expect(page.getByText('Tant qu’un sujet est « Non défini », Tempo ne calcule ni ne crédite rien', { exact: false })).toBeVisible();

  const sick = page.getByRole('group', { name: 'Report maladie' });
  const order = page.getByRole('group', { name: 'Ordre des départs' });
  const unit = page.getByRole('group', { name: 'Unité de décompte' });
  const confirmation = page.getByRole('checkbox', { name: /Je confirme que l’organisation choisit ces réglages/ });
  const save = page.getByRole('button', { name: 'Enregistrer', exact: true });
  await expect(sick.getByRole('radio', { name: 'Non défini' })).toBeChecked();
  await expect(unit.getByRole('radio', { name: 'Non défini' })).toBeChecked();

  // Un accord sans référence est refusé côté serveur, sans rien perdre de la saisie.
  await sick.getByRole('radio', { name: 'Accord ou convention applicable' }).check();
  await order.getByRole('radio', { name: 'Dispositions légales supplétives' }).check();
  await unit.getByRole('radio', { name: 'Jours ouvrables' }).check();
  await confirmation.check();
  await save.click();
  await expect(page.getByRole('alert').filter({ hasText: 'Une référence est obligatoire' })).toBeVisible();
  await expect(sick.getByRole('radio', { name: 'Accord ou convention applicable' })).toBeChecked();
  await expect(order.getByRole('radio', { name: 'Dispositions légales supplétives' })).toBeChecked();
  await expect(unit.getByRole('radio', { name: 'Jours ouvrables' })).toBeChecked();
  const initial = (await client.query('SELECT settings FROM "Organization" WHERE id=$1', [organizationId])).rows[0].settings;
  expect(initial.leaveRules).toBeUndefined();

  // Sans confirmation, le changement est refusé lui aussi.
  await sick.getByLabel('Référence (obligatoire pour un accord)').fill('  Accord d’entreprise du 12 mars 2026  ');
  await confirmation.uncheck();
  await save.click();
  await expect(page.getByRole('alert').filter({ hasText: 'Confirmez le changement' })).toBeVisible();

  await confirmation.check();
  await save.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Réglage enregistré.', { exact: true })).toBeVisible();
  const settings = (await client.query('SELECT settings FROM "Organization" WHERE id=$1', [organizationId])).rows[0].settings;
  expect(settings.leavePeriod).toEqual({ startMonth: 4, startDay: 1 });
  expect(settings.leaveRules).toMatchObject({
    sickCarryover: { regime: 'AGREEMENT', reference: 'Accord d’entreprise du 12 mars 2026', validatedById: userId },
    splitting: { regime: 'NOT_DEFINED', reference: null, validatedById: null },
    departureOrder: { regime: 'LEGAL_DEFAULT', validatedById: userId },
    dayUnit: 'OUVRABLES',
    dayUnitValidatedById: userId,
  });
  await expect(page.getByText('Accord d’entreprise du 12 mars 2026', { exact: true })).toBeVisible();
  const sickCard = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Report maladie', exact: true }) });
  await expect(sickCard).toContainText('Validé par : Camille Règles');
  expect((await client.query('SELECT count(*)::int AS n FROM "AuditEvent" WHERE "organizationId"=$1 AND action=\'leaverules.update\'', [organizationId])).rows[0].n).toBe(1);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});
