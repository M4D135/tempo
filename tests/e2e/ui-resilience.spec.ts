// Lot 14 (interface) : constats U2 et U3 vérifiés dans un vrai navigateur.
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

async function fixture() {
  const orgId = `ui-resilience-${randomUUID()}`; const userId = randomUUID(); const teamId = randomUUID(); const policyId = randomUUID();
  const email = `ui-resilience-${randomUUID()}@tempo.test`;
  await client.query('INSERT INTO "Organization" (id,name,slug,"updatedAt") VALUES ($1,$2,$1,NOW())', [orgId, 'Résilience de vérification']);
  await client.query('INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,"isSuperAdmin","passwordHash","updatedAt") VALUES ($1,$2,$3,\'Camille\',\'Test\',\'ADMIN\',true,$4,NOW())', [userId, orgId, email, await hashPassword(E2E_PASSWORD)]);
  await client.query('INSERT INTO "Team" (id,"organizationId",name,"managerId") VALUES ($1,$2,\'Équipe de vérification\',$3)', [teamId, orgId, userId]);
  await client.query('UPDATE "User" SET "primaryTeamId"=$1 WHERE id=$2', [teamId, userId]);
  await client.query('INSERT INTO "TeamAttendancePolicy" (id,"organizationId","teamId","effectiveFrom","attendanceEnabled","webClockEnabled","createdById") VALUES ($1,$2,$3,\'2019-01-01\',true,true,$4)', [policyId, orgId, teamId, userId]);
  const cleanup = async () => {
    await client.query('DELETE FROM "Session" WHERE "userId"=$1', [userId]);
    await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "Notification" WHERE "userId"=$1', [userId]);
    await client.query('DELETE FROM "TeamAttendancePolicy" WHERE "organizationId"=$1', [orgId]);
    await client.query('UPDATE "User" SET "primaryTeamId"=NULL WHERE id=$1', [userId]);
    await client.query('DELETE FROM "Team" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "User" WHERE id=$1', [userId]);
    await client.query('DELETE FROM "Organization" WHERE id=$1', [orgId]);
  };
  return { orgId, userId, teamId, email, cleanup };
}
async function login(page: import('@playwright/test').Page, email: string) {
  await page.goto('/login'); await page.getByLabel('Adresse email').fill(email); await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click(); await page.waitForURL('**/accueil');
}

test('U2 : hors connexion, le retour au premier plan garde la badgeuse', async ({ page, context }) => {
  const data = await fixture();
  try {
    await login(page, data.email);
    await page.goto(`/pointage?teamId=${data.teamId}`);
    const clock = page.locator('section[aria-label="Ma badgeuse"]');
    await expect(clock).toBeVisible();
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForTimeout(1500);
    expect(page.url()).toContain('/pointage');
    await expect(clock).toBeVisible();
    await context.setOffline(false);
  } finally { await data.cleanup(); }
});

test('U3 : une session révoquée mène à la connexion, pas à l’écran d’erreur', async ({ page }) => {
  const data = await fixture();
  try {
    await login(page, data.email);
    await page.goto('/admin');
    await client.query('DELETE FROM "Session" WHERE "userId"=$1', [data.userId]);
    await page.goto('/admin/utilisateurs');
    await page.waitForURL('**/login**');
    await expect(page.getByText('Quelque chose s’est mal passé')).toHaveCount(0);
  } finally { await data.cleanup(); }
});

test('U4 : après un refus de connexion, le courriel saisi reste', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill('personne-inconnue@tempo.test');
  await page.getByLabel('Mot de passe').fill('mauvais-mot-de-passe');
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await expect(page.getByText('Identifiants incorrects.')).toBeVisible();
  await expect(page.getByLabel('Adresse email')).toHaveValue('personne-inconnue@tempo.test');
  await expect(page.getByLabel('Mot de passe')).toHaveValue('');
});

test('U6 : le raccourcissement propose la veille et l’erreur s’affiche dans la fenêtre', async ({ page }) => {
  const data = await fixture();
  const typeId = randomUUID(); const requestId = randomUUID();
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  try {
    await client.query('INSERT INTO "LeaveType" (id,"organizationId",code,label,"requiresBalance") VALUES ($1,$2,\'SYN\',\'Absence synthétique\',false)', [typeId, data.orgId]);
    await client.query('INSERT INTO "LeaveRequest" (id,"organizationId","userId","leaveTypeId","startDate","endDate","chargedQuantity",status,version,"updatedAt") VALUES ($1,$2,$3,$4,$5,$6,3,\'APPROVED\',1,NOW())', [requestId, data.orgId, data.userId, typeId, day(30), day(32)]);
    await login(page, data.email);
    await page.goto(`/demandes/${requestId}`);
    await page.getByRole('button', { name: 'Raccourcir' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel('Nouvelle date de fin')).toHaveValue(day(31));
    await dialog.getByLabel('Nouvelle date de fin').fill(day(32));
    await expect(dialog.getByRole('button', { name: 'Demander le raccourcissement' })).toBeDisabled();
    await dialog.getByLabel('Nouvelle date de fin').fill(day(20));
    await dialog.getByRole('button', { name: 'Demander le raccourcissement' }).click();
    await expect(dialog.getByRole('alert').first()).toBeVisible();
    await expect(page.locator('main [role="alert"]').filter({ hasNot: dialog })).toHaveCount(0);
  } finally {
    await client.query('DELETE FROM "LeaveRequestEvent" WHERE "requestId"=$1', [requestId]);
    await client.query('DELETE FROM "ApprovalStep" WHERE "leaveRequestId"=$1', [requestId]);
    await client.query('DELETE FROM "LeaveRequest" WHERE id=$1', [requestId]);
    await client.query('DELETE FROM "LeaveType" WHERE id=$1', [typeId]);
    await data.cleanup();
  }
});

test('U8 : la vue année se parcourt au clavier et ses onglets sont nommés', async ({ page }) => {
  const data = await fixture();
  try {
    await login(page, data.email);
    await page.goto('/calendrier?vue=annee');
    await expect(page.getByRole('tab', { name: 'Équipe' })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Membres' })).toBeVisible();
    const first = page.locator('[data-date$="-01"]').first();
    await first.focus();
    const start = await first.getAttribute('data-date');
    await page.keyboard.press('ArrowRight');
    const next = new Date(`${start}T12:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
    await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.date)).toBe(next.toISOString().slice(0, 10));
    await page.keyboard.press('ArrowDown');
    next.setUTCDate(next.getUTCDate() + 7);
    await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.date)).toBe(next.toISOString().slice(0, 10));
  } finally { await data.cleanup(); }
});

test('U8 : le focus suit les étapes de la demande @mobile', async ({ page }) => {
  await login(page, 'collaborateur@tempo.local');
  await page.goto('/poser');
  await page.getByRole('radio', { name: /Congé sans solde/ }).click();
  await expect(page.getByRole('heading', { name: 'Étape 2 sur 5 : Dates' })).toBeFocused();
});
