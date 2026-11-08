import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { addDays, todayISO } from '../../src/lib/dates';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

// Fixture explicite dans la base jetable du projet en cours.
// La sollicitation et les réponses passent ensuite par les véritables écrans.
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

test('relais explicite, réponse confidentielle, nouvelle passation et refus réel @release @mobile', async ({ page }, testInfo) => {
  const requestId = `release-handover-${randomUUID()}`;
  const actorRows = await client.query<{ id: string; organizationId: string; email: string }>(
    'SELECT id, "organizationId", email FROM "User" WHERE email = ANY($1::text[])',
    [['collaborateur@tempo.local', 'hugo.vincent@tempo.local']],
  );
  const owner = actorRows.rows.find((user) => user.email === 'collaborateur@tempo.local')!;
  const backup = actorRows.rows.find((user) => user.email === 'hugo.vincent@tempo.local')!;
  expect(owner).toBeDefined();
  expect(backup?.organizationId).toBe(owner.organizationId);
  const leaveType = (await client.query<{ id: string }>('SELECT id FROM "LeaveType" WHERE "organizationId" = $1 AND code = $2', [owner.organizationId, 'CSS'])).rows[0];
  expect(leaveType).toBeDefined();
  const date = addDays(todayISO(), 180);
  let handoverId: string | undefined;
  const readRequest = async () => (await client.query<{ status: string; version: number; chargedQuantity: number; ledger: number }>(
    `SELECT r.status, r.version, r."chargedQuantity"::float8 AS "chargedQuantity",
      (SELECT COUNT(*)::int FROM "LeaveBalanceTransaction" t WHERE t."requestId" = r.id) AS ledger
     FROM "LeaveRequest" r WHERE r.id = $1`, [requestId],
  )).rows[0];
  const readHandover = async () => (await client.query<{ id: string; status: string; version: number }>(
    'SELECT id, status, version FROM "LeaveHandover" WHERE "requestId" = $1', [requestId],
  )).rows[0];

  try {
    await client.query(
      `INSERT INTO "LeaveRequest" (id, "organizationId", "userId", "leaveTypeId", "startDate", "endDate", "startPart", "endPart", "chargedQuantity", status, version, "backupUserId", "handoverNote", "privateReason", "publicComment", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $5, 'MORNING', 'MORNING', 0.5, 'PENDING', 1, $6, $7, $8, $9, NOW())`,
      [requestId, owner.organizationId, owner.id, leaveType.id, date, backup.id,
        'Dossier synthétique à suivre.', 'MOTIF_PRIVE_RELAIS_E2E', 'COMMENTAIRE_NON_PARTAGE_RELAIS_E2E'],
    );
    await login(page, owner.email);
    await page.goto(`/demandes/${requestId}`);
    const panel = page.getByRole('region', { name: 'Relais et passation', exact: true });
    await expect(panel.getByText('Confirmation non demandée', { exact: true })).toBeVisible();
    expect(await readHandover()).toBeUndefined();
    await panel.getByRole('button', { name: 'Demander la confirmation', exact: true }).click();
    await expect(panel.getByText('En attente de réponse', { exact: true })).toBeVisible();
    const initial = await readHandover();
    handoverId = initial.id;
    expect(initial).toMatchObject({ status: 'REQUESTED', version: 1 });
    const requestBeforeResponse = await readRequest();

    await login(page, backup.email);
    const actions = page.getByRole('region', { name: 'À faire', exact: true });
    const relayAction = actions.locator(`a[href="/relais#${handoverId}"]`);
    await expect(relayAction).toBeVisible();
    await expect(actions).not.toContainText('Dossier synthétique à suivre.');
    await expect(actions).not.toContainText('MOTIF_PRIVE_RELAIS_E2E');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await actions.screenshot({ path: testInfo.outputPath('home-actions.png') });
    await relayAction.click();
    let card = page.locator(`[id="${handoverId}"]`);
    await expect(card.getByText('Dossier synthétique à suivre.', { exact: true })).toBeVisible();
    await expect(page.locator('body')).not.toContainText('MOTIF_PRIVE_RELAIS_E2E');
    await expect(page.locator('body')).not.toContainText('COMMENTAIRE_NON_PARTAGE_RELAIS_E2E');
    // Use the logged-in browser's cookie policy also on HTTP loopback IPs.
    // Playwright's separate API client can omit Secure cookies on 127.0.0.1.
    const forbiddenRequest = await page.evaluate(async (url) => {
      const response = await fetch(url, { credentials: 'same-origin' });
      return { status: response.status, body: await response.text() };
    }, `/api/v1/leave-requests/${requestId}`);
    expect([403, 404]).toContain(forbiddenRequest.status);
    expect(forbiddenRequest.body).not.toContain('MOTIF_PRIVE_RELAIS_E2E');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await page.screenshot({ path: testInfo.outputPath('handover-inbox.png'), fullPage: true });
    await card.getByRole('button', { name: 'Je confirme le relais', exact: true }).click();
    await expect(card.getByText('Relais confirmé', { exact: true })).toBeVisible();
    expect(await readHandover()).toMatchObject({ status: 'ACCEPTED', version: 2 });
    expect(await readRequest()).toEqual(requestBeforeResponse);
    await page.goto('/accueil');
    await expect(page.locator(`a[href="/relais#${handoverId}"]`)).toHaveCount(0);

    await login(page, owner.email);
    await page.goto(`/demandes/${requestId}`);
    await expect(panel.getByText('Relais confirmé', { exact: true })).toBeVisible();
    await panel.getByRole('button', { name: 'Préparer la passation', exact: true }).click();
    await panel.getByRole('textbox', { name: /Note de passation partagée avec le relais/ }).fill('Nouvelle consigne à confirmer ensemble.');
    await panel.getByRole('button', { name: 'Enregistrer la passation', exact: true }).click();
    await expect(panel.getByText('Confirmation à renouveler', { exact: true })).toBeVisible();
    expect(await readHandover()).toMatchObject({ status: 'INVALIDATED', version: 3 });
    await panel.getByRole('button', { name: 'Demander la confirmation', exact: true }).click();
    await expect(panel.getByText('En attente de réponse', { exact: true })).toBeVisible();
    expect(await readHandover()).toMatchObject({ status: 'REQUESTED', version: 4 });
    const requestBeforeRefusal = await readRequest();

    await login(page, backup.email);
    await page.goto('/relais');
    card = page.locator(`[id="${handoverId}"]`);
    await expect(card.getByText('Nouvelle consigne à confirmer ensemble.', { exact: true })).toBeVisible();
    await card.getByRole('button', { name: 'Je ne peux pas assurer ce relais', exact: true }).click();
    await expect(card.getByText('Relais décliné', { exact: true })).toBeVisible();
    expect(await readHandover()).toMatchObject({ status: 'DECLINED', version: 5 });
    expect(await readRequest()).toEqual(requestBeforeRefusal);
    const history = await client.query<{ type: string }>('SELECT type FROM "LeaveRequestEvent" WHERE "requestId" = $1 AND type LIKE $2 ORDER BY "createdAt", id', [requestId, 'handover_%']);
    expect(history.rows.map((row) => row.type)).toEqual(expect.arrayContaining([
      'handover_requested', 'handover_accepted', 'handover_invalidated', 'handover_updated', 'handover_declined',
    ]));
    await client.query('UPDATE "LeaveRequest" SET status = $1 WHERE id = $2', ['CHANGES_REQUESTED', requestId]);
    await login(page, owner.email);
    const otherChanges = actions.locator('details > summary');
    if (await otherChanges.count()) await otherChanges.click();
    await expect(actions.locator(`a[href="/demandes/${requestId}"]`)).toBeVisible();
    await expect(actions).not.toContainText('MOTIF_PRIVE_RELAIS_E2E');
  } finally {
    if (handoverId) await client.query('DELETE FROM "Notification" WHERE "sourceKey" LIKE $1', [`handover:${handoverId}:%`]);
    await client.query('DELETE FROM "AuditEvent" WHERE "subjectId" = $1 AND "organizationId" = $2', [requestId, owner.organizationId]);
    await client.query('DELETE FROM "LeaveRequest" WHERE id = $1 AND "organizationId" = $2', [requestId, owner.organizationId]);
  }
});
