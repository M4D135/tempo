import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { E2E_PASSWORD as PASSWORD, projectDatabaseUrl } from './environment';

// Constat R3 : export de ses propres données depuis le profil, et trace
// d'audit quand un tiers lit un motif privé.

let client: pg.Client;
let privateRequestId: string | undefined;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
test.afterEach(async () => {
  if (!privateRequestId) return;
  await client.query('DELETE FROM "AuditEvent" WHERE "subjectId" = $1', [privateRequestId]);
  await client.query('DELETE FROM "LeaveRequest" WHERE id = $1', [privateRequestId]);
  privateRequestId = undefined;
});
test.afterAll(async () => { await client?.end(); });

async function login(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(PASSWORD);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await page.waitForURL('**/accueil');
}

test('le profil télécharge un export JSON de ses seules données @mobile', async ({ page }) => {
  await login(page, 'collaborateur@tempo.local');
  await page.goto('/profil#profil-donnees');
  const card = page.locator('#profil-donnees');
  await expect(card.getByRole('heading', { name: 'Vos données' })).toBeVisible();
  // Le fichier n'est pas une copie de tout ce que Tempo conserve : la carte
  // dit ce qu'il contient, sans liste fermée des exclusions (relecture croisée).
  await expect(card.getByText('Les autres données vous concernant', { exact: false })).toBeVisible();
  await expect(card.getByText('délégations', { exact: false })).toBeVisible();
  const downloadPromise = page.waitForEvent('download');
  const responsePromise = page.waitForResponse((response) => response.url().endsWith('/api/v1/me/export'));
  await card.getByRole('button', { name: 'Télécharger mes données (.json)' }).click();
  const response = await responsePromise;
  expect(response.status(), 'L’API doit terminer l’export avant le téléchargement').toBe(200);
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^tempo-mes-donnees-\d{4}-\d{2}-\d{2}\.json$/);
  const path = await download.path();
  const { readFile } = await import('node:fs/promises');
  const document = JSON.parse(await readFile(path!, 'utf8'));
  expect(document.format).toBe('tempo.personal-export.v1');
  expect(document.person.email).toBe('collaborateur@tempo.local');
  expect(document.counts.leaveRequests).toBeGreaterThan(0);
  expect(JSON.stringify(document)).not.toContain('manager@tempo.local');
  // Aucun débordement horizontal, y compris sur téléphone.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

// Rapport H §8 (« soi-même, responsable ») : sans droit de responsable, la
// personne exporte son propre décompte de pointage depuis le même écran
// (relecture croisée de la vague 3, défaut 4).
test('le profil télécharge le décompte de pointage de la personne connectée @mobile', async ({ page }) => {
  await login(page, 'collaborateur@tempo.local');
  await page.goto('/profil#profil-donnees');
  const card = page.locator('#profil-donnees');
  const downloadPromise = page.waitForEvent('download');
  await card.getByRole('button', { name: 'Télécharger mon décompte de pointage du mois en cours (.csv)' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^tempo-mon-pointage-\d{4}-\d{2}-01-\d{4}-\d{2}-\d{2}\.csv$/);
  const { readFile } = await import('node:fs/promises');
  const [header] = (await readFile((await download.path())!, 'utf8')).replace(/^\uFEFF/, '').split('\r\n');
  expect(header).toBe('Équipe;Date;Minutes pointées;Minutes de pause;Minutes prévues;État de la journée;Correction appliquée;Validation;Repères');
  const { rows: [event] } = await client.query(
    `SELECT a.data FROM "AuditEvent" a JOIN "User" u ON u.id = a."actorId"
     WHERE a.action = 'export.attendance' AND u.email = 'collaborateur@tempo.local' ORDER BY a."createdAt" DESC LIMIT 1`);
  expect(event.data).toMatchObject({ scope: 'self' });
  await expect(card.getByRole('button', { name: 'Télécharger mon décompte de pointage du mois précédent (.csv)' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('la lecture d’un motif privé par l’administration est tracée une fois par jour', async ({ page }) => {
  const motif = `Motif e2e ${Date.now()}`;
  privateRequestId = `private-read-${randomUUID()}`;
  const { rows: [request] } = await client.query<{ id: string; organizationId: string }>(
    `INSERT INTO "LeaveRequest" (id,"organizationId","userId","leaveTypeId","startDate","endDate","chargedQuantity","privateReason","updatedAt")
     SELECT $1,r."organizationId",r."userId",r."leaveTypeId",r."startDate",r."endDate",r."chargedQuantity",$2,NOW()
     FROM "LeaveRequest" r JOIN "User" u ON u.id = r."userId"
     WHERE u.email = 'collaborateur@tempo.local' ORDER BY r."startDate" DESC LIMIT 1
     RETURNING id, "organizationId"`, [privateRequestId, motif]);
  const count = async () => Number((await client.query(
    `SELECT count(*) FROM "AuditEvent" a JOIN "User" u ON u.id = a."actorId"
     WHERE a.action = 'leave_request.private_reason_read' AND a."subjectId" = $1 AND u.email = 'admin@tempo.local'`,
    [request.id])).rows[0].count);
  const before = await count();

  await login(page, 'admin@tempo.local');
  await page.goto(`/demandes/${request.id}`);
  await expect(page.getByText(motif)).toBeVisible();
  await expect(page.getByText('votre consultation est enregistrée dans le journal d’audit')).toBeVisible();
  await page.reload();
  await expect(page.getByText(motif)).toBeVisible();
  expect(await count()).toBe(before + 1);
  const { rows: [event] } = await client.query(
    `SELECT data::text AS data FROM "AuditEvent" WHERE action = 'leave_request.private_reason_read' AND "subjectId" = $1`, [request.id]);
  expect(event.data).not.toContain(motif);
});
