import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import pg from 'pg';
import { hashPassword } from '../../src/server/auth-password';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

let client: pg.Client;
let fixture: { organizationId: string; adminId: string; targetId: string; typeId: string } | undefined;

test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
test.afterEach(async () => {
  if (!fixture) return;
  const { organizationId, adminId, targetId } = fixture;
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL tempo.test_cleanup = '1'");
    await client.query('DELETE FROM "RechargeProgram" WHERE "organizationId"=$1', [organizationId]);
    await client.query('DELETE FROM "LeaveBalanceTransaction" WHERE "accountId" IN (SELECT id FROM "LeaveBalanceAccount" WHERE "userId"=$1)', [targetId]);
    await client.query('DELETE FROM "LeaveBalanceAccount" WHERE "userId"=$1', [targetId]);
    await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1', [organizationId]);
    await client.query('DELETE FROM "LeaveType" WHERE id=$1', [fixture.typeId]);
    await client.query('DELETE FROM "User" WHERE id IN ($1,$2)', [adminId, targetId]);
    await client.query('DELETE FROM "Organization" WHERE id=$1', [organizationId]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
  fixture = undefined;
});
test.afterAll(async () => { await client?.end(); });

function futureDate(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

async function createFixture() {
  const organizationId = `recharge-browser-${randomUUID()}`;
  const adminId = randomUUID();
  const targetId = randomUUID();
  const typeId = randomUUID();
  const email = `${adminId}@test.local`;
  fixture = { organizationId, adminId, targetId, typeId };
  await client.query('INSERT INTO "Organization" (id,name,slug,"updatedAt") VALUES ($1,\'Recharges synthétiques\',$1,NOW())', [organizationId]);
  await client.query(
    'INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,"passwordHash","updatedAt") VALUES ($1,$2,$3,\'Camille\',\'Recharge\',\'ADMIN\',$4,NOW())',
    [adminId, organizationId, email, await hashPassword(E2E_PASSWORD)],
  );
  await client.query(
    'INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,"updatedAt") VALUES ($1,$2,$3,\'Cible\',\'Test\',\'EMPLOYEE\',NOW())',
    [targetId, organizationId, `${targetId}@test.local`],
  );
  await client.query('INSERT INTO "LeaveType" (id,"organizationId",code,label) VALUES ($1,$2,\'RECHARGE\',\'Congé recharge\')', [typeId, organizationId]);
  return { organizationId, adminId, targetId, typeId, email };
}

test('programme de recharge : aperçu, activation bornée, pause, édition et refus @release @mobile', async ({ page }) => {
  const { organizationId, targetId, typeId, email } = await createFixture();
  const firstDate = futureDate(60);

  await page.goto('/login', { timeout: 15_000 });
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
  await page.goto('/admin/recharges');

  const form = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Nouveau programme' }) });
  await form.getByLabel('Nom').fill('Recharge E2E');
  await form.getByLabel('Type de congé').selectOption(typeId);
  await form.getByLabel('Motif (visible dans le grand livre)').fill('Accord de test');
  await form.getByLabel('Cadence').selectOption('MONTHLY');
  await form.getByLabel('Première attribution').fill(firstDate);
  await form.getByLabel('Quantité (jours)').fill('2');
  await form.getByLabel('Portée').selectOption('USERS');
  await form.getByRole('checkbox', { name: 'Cible Test' }).check();
  await form.getByRole('button', { name: 'Prévisualiser', exact: true }).click();
  await expect(form.getByRole('status')).toContainText('Bénéficiaires créditables : 1 sur 1');
  await expect(form.getByRole('button', { name: 'Créer (en pause)', exact: true })).toBeEnabled();
  await form.getByRole('button', { name: 'Créer (en pause)', exact: true }).click();
  await expect(form.getByText('Programme créé (en pause)', { exact: false })).toBeVisible();

  const card = page.getByText('Recharge E2E', { exact: true }).locator('xpath=ancestor::section[1]');
  await expect(card).toBeVisible();
  await expect(card.getByText('En pause', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Activer…', exact: true }).click();
  await expect(card.getByRole('status')).toContainText('Aucune occurrence antérieure ne sera créditée');
  await card.getByRole('button', { name: 'Confirmer l’activation', exact: true }).click();
  await expect(card.getByText('Programme activé', { exact: false })).toBeVisible();
  await expect(card.getByText('Actif', { exact: true })).toBeVisible();
  await expect(card.getByText(`Crédite depuis le`, { exact: false })).toBeVisible();

  await card.getByRole('button', { name: 'Mettre en pause', exact: true }).click();
  await expect(card.getByText('En pause', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Activer…', exact: true }).click();
  await card.getByRole('button', { name: 'Confirmer l’activation', exact: true }).click();
  await expect(card.getByText('Actif', { exact: true })).toBeVisible();

  await card.getByRole('button', { name: 'Modifier', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Modifier « Recharge E2E »' })).toBeVisible({ timeout: 10_000 });
  await page.getByLabel('Quantité (jours)').last().fill('3');
  await page.getByRole('button', { name: 'Prévisualiser', exact: true }).last().click();
  await expect(page.getByRole('status').filter({ hasText: 'occurrence(s) à venir' }).last()).toContainText('Bénéficiaires');
  await page.getByRole('button', { name: 'Enregistrer les modifications', exact: true }).click();
  await expect(card.getByText('v2', { exact: true })).toBeVisible();

  const program = (await client.query('SELECT id FROM "RechargeProgram" WHERE "organizationId"=$1 AND name=$2', [organizationId, 'Recharge E2E'])).rows[0];
  await client.query(
    'INSERT INTO "RechargeRun" (id,"programId","organizationId","occurrenceDate","programVersion",status,posted,skipped,failed,quantity,"beneficiaryIds","skippedIds","updatedAt") VALUES ($1,$2,$3,$4,2,\'POSTED\',1,0,0,3,$5::jsonb,\'[]\'::jsonb,NOW())',
    [randomUUID(), program.id, organizationId, firstDate, JSON.stringify([targetId])],
  );
  await page.reload();
  const lockedCard = page.getByText('Recharge E2E', { exact: true }).locator('xpath=ancestor::section[1]');
  await expect(lockedCard.getByText('Créditée', { exact: false })).toBeVisible();
  await lockedCard.getByRole('button', { name: 'Modifier', exact: true }).click();
  await expect(page.getByLabel('Cadence').last()).toBeDisabled();
  await expect(page.getByText('Le calendrier est figé', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Annuler', exact: true }).click();

  const onceForm = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Nouveau programme' }) });
  await onceForm.getByLabel('Nom').fill('Recharge passée');
  await onceForm.getByLabel('Type de congé').selectOption(typeId);
  await onceForm.getByLabel('Cadence').selectOption('ONCE');
  await onceForm.getByLabel('Première attribution').fill('2020-01-05');
  await onceForm.getByLabel('Quantité (jours)').fill('1');
  await onceForm.getByLabel('Portée').selectOption('USERS');
  await onceForm.getByRole('checkbox', { name: 'Cible Test' }).check();
  await onceForm.getByRole('button', { name: 'Prévisualiser', exact: true }).click();
  await onceForm.getByRole('button', { name: 'Créer (en pause)', exact: true }).click();
  const onceCard = page.getByText('Recharge passée', { exact: true }).locator('xpath=ancestor::section[1]');
  await expect(onceCard).toBeVisible();
  await onceCard.getByRole('button', { name: 'Activer…', exact: true }).click();
  await expect(onceCard.getByText('déjà passée', { exact: false })).toBeVisible();
  await expect(onceCard.getByRole('button', { name: 'Confirmer l’activation', exact: true })).toBeDisabled();

  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});

test('programme de recharge : rattrapage réel d’une occurrence partielle @release @mobile', async ({ page }) => {
  const { organizationId, targetId, typeId, email } = await createFixture();

  await page.goto('/login', { timeout: 15_000 });
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
  await page.goto('/admin/recharges');

  const form = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Nouveau programme' }) });
  await form.getByLabel('Nom').fill('Rattrapage E2E');
  await form.getByLabel('Type de congé').selectOption(typeId);
  await form.getByLabel('Cadence').selectOption('MONTHLY');
  await form.getByLabel('Première attribution').fill('2026-01-15');
  await form.getByLabel('Jour du mois (1–31)').fill('15');
  await form.getByLabel('Quantité (jours)').fill('2');
  await form.getByLabel('Portée').selectOption('USERS');
  await form.getByRole('checkbox', { name: 'Cible Test' }).check();
  await form.getByRole('button', { name: 'Prévisualiser', exact: true }).click();
  await form.getByRole('button', { name: 'Créer (en pause)', exact: true }).click();

  const card = page.getByText('Rattrapage E2E', { exact: true }).locator('xpath=ancestor::section[1]');
  await card.getByRole('button', { name: 'Activer…', exact: true }).click();
  await card.getByRole('button', { name: 'Confirmer l’activation', exact: true }).click();
  await expect(card.getByText('Actif', { exact: true })).toBeVisible();

  // Une occurrence de janvier a échoué à moitié : le bénéficiaire gelé n'a
  // jamais été crédité. On rejoue uniquement cette écriture manquante.
  const program = (await client.query('SELECT id FROM "RechargeProgram" WHERE "organizationId"=$1 AND name=$2', [organizationId, 'Rattrapage E2E'])).rows[0];
  await client.query('UPDATE "RechargeProgram" SET "activationEffectiveDate"=$2 WHERE id=$1', [program.id, '2026-01-15']);
  await client.query(
    'INSERT INTO "RechargeRun" (id,"programId","organizationId","occurrenceDate","programVersion",status,posted,skipped,failed,quantity,"beneficiaryIds","skippedIds","leaveTypeId","accountYear","updatedAt") VALUES ($1,$2,$3,$4,1,\'PARTIAL\',0,0,0,2,$5::jsonb,\'[]\'::jsonb,$6,2026,NOW())',
    [randomUUID(), program.id, organizationId, '2026-01-15', JSON.stringify([targetId]), typeId],
  );
  await page.reload();

  const catchCard = page.getByText('Rattrapage E2E', { exact: true }).locator('xpath=ancestor::section[1]');
  await catchCard.getByLabel(/Rattraper une occurrence/).selectOption('2026-01-15');
  await catchCard.getByRole('button', { name: 'Préparer le rattrapage', exact: true }).click();
  await expect(catchCard.getByRole('status')).toContainText('1 bénéficiaire(s) créditables');
  await catchCard.getByRole('button', { name: 'Confirmer le rattrapage', exact: true }).click();
  await expect(catchCard.getByText('crédit(s) ajouté(s)', { exact: false })).toBeVisible();

  const runRow = (await client.query(
    'SELECT status, posted FROM "RechargeRun" WHERE "programId"=$1 AND "occurrenceDate"=$2',
    [program.id, '2026-01-15'],
  )).rows[0];
  const posted = await client.query(
    'SELECT count(*)::int AS n FROM "LeaveBalanceTransaction" WHERE "sourceKey" LIKE $1',
    [`recharge:${program.id}:2026-01-15:%`],
  );
  expect(runRow.status).toBe('POSTED');
  expect(posted.rows[0].n).toBe(1);
});
