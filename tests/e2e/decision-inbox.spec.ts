import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { addDays, todayISO } from '../../src/lib/dates';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

// Fixtures synthétiques uniquement dans la base jetable du projet en cours.
let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
test.afterAll(async () => { await client?.end(); });

async function login(page: Page, email: string) {
  await page.context().clearCookies();
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
}

test('file complète, mêmes décisions et filtres sur les deux pages @release @mobile', async ({ page }, testInfo) => {
  const suffix = randomUUID();
  const ids = { cancellation: `release-cancel-${suffix}`, shortening: `release-shorten-${suffix}`, past: `release-past-${suffix}`, later: `release-later-${suffix}`, balance: `release-balance-${suffix}` };
  const actor = (await client.query<{ id: string; organizationId: string; managerId: string; managerEmail: string; timezone: string }>(
    `SELECT u.id, u."organizationId", manager.id AS "managerId", manager.email AS "managerEmail", manager.timezone
     FROM "User" u JOIN "User" manager ON manager.id = u."managerId" AND manager."organizationId" = u."organizationId"
     WHERE u.email = $1 AND manager.email = $2`, ['collaborateur@tempo.local', 'manager@tempo.local'],
  )).rows[0];
  expect(actor).toBeDefined();
  const types = (await client.query<{ id: string; code: string }>('SELECT id, code FROM "LeaveType" WHERE "organizationId" = $1 AND code IN ($2, $3)', [actor.organizationId, 'CSS', 'CP'])).rows;
  const absenceType = types.find((type) => type.code === 'CSS')!;
  const balanceType = types.find((type) => type.code === 'CP')!;
  expect(absenceType).toBeDefined();
  expect(balanceType).toBeDefined();
  const today = todayISO(actor.timezone);
  const requests = [
    { id: ids.cancellation, status: 'CANCELLATION_PENDING', date: addDays(today, 2), event: 'cancellation_requested' },
    { id: ids.shortening, status: 'SHORTEN_PENDING', date: addDays(today, 4), event: 'shorten_requested' },
    { id: ids.past, status: 'PENDING', date: addDays(today, -3), event: 'submitted' },
    { id: ids.later, status: 'PENDING', date: addDays(today, 35), event: 'submitted' },
  ];
  try {
    for (const request of requests) {
      await client.query(
        `INSERT INTO "LeaveRequest" (id, "organizationId", "userId", "leaveTypeId", "startDate", "endDate", "chargedQuantity", status, version, "privateReason", "updatedAt")
         VALUES ($1, $2, $3, $4, $5, $5, 1, $6::"LeaveRequestStatus", 1, $7, NOW())`,
        [request.id, actor.organizationId, actor.id, absenceType.id, request.date, request.status, 'MOTIF_PRIVE_FILE_E2E'],
      );
      await client.query('INSERT INTO "ApprovalStep" (id, "leaveRequestId", sequence, "approverUserId", "requestVersion") VALUES ($1, $2, 1, $3, 1)', [`step-${request.id}`, request.id, actor.managerId]);
      await client.query('INSERT INTO "LeaveRequestEvent" (id, "requestId", type, "actorId") VALUES ($1, $2, $3, $4)', [`event-${request.id}`, request.id, request.event, actor.id]);
    }
    await client.query(
      `INSERT INTO "BalanceAdjustmentRequest" (id, "organizationId", "requesterId", "leaveTypeId", "effectiveDate", quantity, reason, "approverUserId", "clientRequestId", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, 0.5, $6, $7, $1, NOW())`,
      [ids.balance, actor.organizationId, actor.id, balanceType.id, addDays(today, -1), 'RAISON_PRIVEE_FILE_E2E', actor.managerId],
    );
    await login(page, actor.managerEmail);
    let orderedIds: string[] = [];
    for (const path of ['/validations', '/pilotage?vue=decisions']) {
      await page.goto(path);
      const inbox = page.getByRole('region', { name: 'File de décisions', exact: true });
      await expect(inbox).toBeVisible();
      const rows = inbox.locator('[data-decision-id]');
      const actualIds = await rows.evaluateAll((elements) => elements.map((element) => element.getAttribute('data-decision-id')!));
      if (orderedIds.length) expect(actualIds).toEqual(orderedIds);
      else orderedIds = actualIds;
      await expect(inbox.getByRole('status')).toHaveText(`${actualIds.length} décisions affichées`);
      await expect(inbox.locator(`[data-decision-id="request:${ids.cancellation}"]`)).toContainText('Annulation');
      await expect(inbox.locator(`[data-decision-id="request:${ids.shortening}"]`)).toContainText('Raccourcissement');
      const past = inbox.locator(`[data-decision-id="request:${ids.past}"]`);
      await expect(past).toContainText('Période terminée — à régulariser');
      await expect(past).not.toContainText('En cours');
      const balance = inbox.locator(`[data-decision-id="balance:${ids.balance}"]`);
      await expect(balance).toContainText('Correction de solde');
      await expect(balance).toContainText('+0,5 j');
      await expect(balance).toHaveAttribute('href', `/validations/ajustements/${ids.balance}`);
      await expect(inbox).not.toContainText('MOTIF_PRIVE_FILE_E2E');
      await expect(inbox).not.toContainText('RAISON_PRIVEE_FILE_E2E');

      await inbox.getByLabel('Type de décision').selectOption('balance');
      await expect(balance).toBeVisible();
      await expect(inbox.locator('[data-decision-id^="request:"]')).toHaveCount(0);
      const balanceCount = await rows.count();
      await expect(inbox.getByRole('status')).toHaveText(`${balanceCount} sur ${actualIds.length} décision${balanceCount > 1 ? 's' : ''} affichée${balanceCount > 1 ? 's' : ''}`);
      for (const [kind, id] of [['cancellation', ids.cancellation], ['shortening', ids.shortening]]) {
        await inbox.getByLabel('Type de décision').selectOption(kind);
        await expect(inbox.locator(`[data-decision-id="request:${id}"]`)).toBeVisible();
        await expect(balance).toHaveCount(0);
      }
      await inbox.getByLabel('Type de décision').selectOption('all');
      await inbox.getByRole('checkbox', { name: /À traiter rapidement/ }).check();
      await expect(inbox.locator(`[data-decision-id="request:${ids.later}"]`)).toHaveCount(0);
      await expect(past).toBeVisible();
      await expect(balance).toBeVisible();
      await inbox.getByRole('checkbox', { name: /À traiter rapidement/ }).uncheck();
      await expect(rows).toHaveCount(actualIds.length);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    }
    expect(orderedIds.indexOf(`request:${ids.cancellation}`)).toBeLessThan(orderedIds.indexOf(`request:${ids.past}`));
    expect(orderedIds.indexOf(`request:${ids.past}`)).toBeLessThan(orderedIds.indexOf(`request:${ids.later}`));
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await page.screenshot({ path: testInfo.outputPath('decision-inbox.png'), fullPage: true });
  } finally {
    await client.query('DELETE FROM "BalanceAdjustmentRequest" WHERE id = $1 AND "organizationId" = $2', [ids.balance, actor.organizationId]);
    await client.query('DELETE FROM "LeaveRequest" WHERE id = ANY($1::text[]) AND "organizationId" = $2', [requests.map((request) => request.id), actor.organizationId]);
  }
});
