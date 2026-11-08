import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import pg from 'pg';
import { hashPassword } from '../../src/server/auth-password';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
test.afterAll(async () => { await client?.end(); });

let orgId: string | undefined;
test.afterEach(async () => {
  if (!orgId) return;
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL tempo.test_cleanup = '1'");
    await client.query('DELETE FROM "LeaveBalanceTransaction" WHERE "accountId" IN (SELECT a.id FROM "LeaveBalanceAccount" a JOIN "User" u ON u.id=a."userId" WHERE u."organizationId"=$1)', [orgId]);
    await client.query('DELETE FROM "LeaveBalanceAccount" WHERE "userId" IN (SELECT id FROM "User" WHERE "organizationId"=$1)', [orgId]);
    await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "LeavePolicy" WHERE "leaveTypeId" IN (SELECT id FROM "LeaveType" WHERE "organizationId"=$1)', [orgId]);
    await client.query('DELETE FROM "LeaveType" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "Session" WHERE "userId" IN (SELECT id FROM "User" WHERE "organizationId"=$1)', [orgId]);
    await client.query('DELETE FROM "User" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "Organization" WHERE id=$1', [orgId]);
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  finally { await client.query('COMMIT'); }
  orgId = undefined;
});

async function seedOrg(options: { leavePeriod?: { startMonth: number; startDay: number } } = {}) {
  const id = `bulk-${randomUUID()}`;
  orgId = id;
  await client.query(
    'INSERT INTO "Organization" (id,name,slug,"settings","updatedAt") VALUES ($1,$1,$1,$2::jsonb,NOW())',
    [id, JSON.stringify(options.leavePeriod ? { leavePeriod: options.leavePeriod } : {})],
  );
  const adminId = randomUUID();
  await client.query('INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,"passwordHash","isSuperAdmin",status,"updatedAt") VALUES ($1,$2,$3,\'Admin\',\'Crédits\',\'ADMIN\',$4,true,\'ACTIVE\',NOW())', [adminId, id, `${adminId}@bulk.test`, await hashPassword(E2E_PASSWORD)]);
  const typeId = randomUUID();
  await client.query('INSERT INTO "LeaveType" (id,"organizationId",code,label,"requiresBalance") VALUES ($1,$2,\'BULK\',\'Congé groupé\',true)', [typeId, id]);
  for (const [first, last] of [['Alice', 'Martin'], ['Bob', 'Durand']] as const) {
    const uid = randomUUID();
    await client.query('INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,status,"updatedAt") VALUES ($1,$2,$3,$4,$5,\'EMPLOYEE\',\'ACTIVE\',NOW())', [uid, id, `${uid}@bulk.test`, first, last]);
  }
  return { adminId, typeId, email: `${adminId}@bulk.test` };
}

async function login(page: import('@playwright/test').Page, email: string) {
  await page.goto('/login', { timeout: 15_000 });
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
}

async function allocationTotal(type: string) {
  const r = await client.query(
    'SELECT coalesce(sum(t.quantity),0)::float AS total, count(*)::int AS n FROM "LeaveBalanceTransaction" t JOIN "LeaveBalanceAccount" a ON a.id=t."accountId" JOIN "User" u ON u.id=a."userId" WHERE u."organizationId"=$1 AND t.type=$2',
    [orgId, type],
  );
  return `${r.rows[0].n}:${r.rows[0].total}`;
}

test('crédits groupés : aperçu obligatoire puis allocation à tous les actifs, écrite au grand livre', async ({ page }) => {
  const { typeId, email } = await seedOrg();
  await login(page, email);
  await page.goto('/admin/soldes');

  await page.getByLabel('Type', { exact: true }).selectOption(typeId);
  await page.getByLabel('Jours / personne', { exact: true }).fill('2');
  await page.getByLabel(/Justification/).fill('Allocation E2E groupée');
  // Périmètre par défaut : « Tous les actifs ».

  await page.getByRole('button', { name: 'Prévisualiser', exact: true }).click();
  await expect(page.getByText(/Aperçu · 3 crédité\(s\)/)).toBeVisible();
  await expect(page.getByText(/Total 6 j/)).toBeVisible();

  // Rien n'est écrit avant la confirmation (compté sur l'organisation du fixture).
  const before = await client.query(
    'SELECT count(*)::int AS n FROM "LeaveBalanceTransaction" t JOIN "LeaveBalanceAccount" a ON a.id=t."accountId" JOIN "User" u ON u.id=a."userId" WHERE u."organizationId"=$1',
    [orgId],
  );
  expect(before.rows[0].n).toBe(0);

  await page.getByRole('button', { name: 'Confirmer l’allocation', exact: true }).click();

  // Le grand livre reçoit exactement 3 écritures ALLOCATION de 2 j (aperçu = saisie).
  await expect.poll(() => allocationTotal('ALLOCATION'), { timeout: 15_000 }).toBe('3:6');
});

test('crédits groupés : N+1 est préfinancé depuis l’UI à la date de début de la période juin-mai', async ({ page }) => {
  const { typeId, email } = await seedOrg({ leavePeriod: { startMonth: 6, startDay: 1 } });
  await login(page, email);
  await page.goto('/admin/soldes');

  const yearSelect = page.getByLabel('Exercice (année de début)');
  const defaultYear = Number(await yearSelect.inputValue());
  const nextYear = defaultYear + 1;
  const nextStart = `${nextYear}-06-01`;

  await yearSelect.selectOption(String(nextYear));
  await expect(page.getByLabel('Date d’attribution')).toHaveValue(nextStart);
  await page.getByLabel('Type', { exact: true }).selectOption(typeId);
  await page.getByLabel('Jours / personne', { exact: true }).fill('1.5');
  await page.getByLabel(/Justification/).fill('Préfinancement N+1');

  await page.getByRole('button', { name: 'Prévisualiser', exact: true }).click();
  await expect(page.getByText(new RegExp(`Aperçu · 3 crédité\\(s\\) · Congé groupé · ${nextStart}`))).toBeVisible();
  await expect(page.getByText(/Total 4,5 j/)).toBeVisible();

  await page.getByRole('button', { name: 'Confirmer l’allocation', exact: true }).click();
  await expect.poll(() => allocationTotal('ALLOCATION'), { timeout: 15_000 }).toBe('3:4.5');

  const dates = await client.query(
    'SELECT DISTINCT t."effectiveDate" AS date FROM "LeaveBalanceTransaction" t JOIN "LeaveBalanceAccount" a ON a.id=t."accountId" JOIN "User" u ON u.id=a."userId" WHERE u."organizationId"=$1',
    [orgId],
  );
  expect(dates.rows.map((row) => row.date)).toEqual([nextStart]);
});
