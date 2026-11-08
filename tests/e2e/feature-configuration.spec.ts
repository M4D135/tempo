import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { hashPassword } from '../../src/server/auth-password';
import { todayISO } from '../../src/lib/dates';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
test.afterAll(async () => { await client?.end(); });
async function save(page: Page) {
  await page.getByRole('button', { name: 'Enregistrer les fonctionnalités', exact: true }).click();
  await expect(page.getByText(/Réglages enregistrés · version/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Enregistrer les fonctionnalités', exact: true })).toBeDisabled();
  await expect(page.getByRole('combobox', { name: 'Filtrer les fonctionnalités', exact: true })).toBeEnabled();
}

test('fonctionnalités : profil explicite, héritage et présence ouverte préservée @release @mobile', async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const orgId = `release-features-${randomUUID()}`;
  const userId = randomUUID();
  const teamId = randomUUID();
  const email = `features-${randomUUID()}@tempo.test`;
  const date = todayISO('Europe/Paris');
  try {
    await client.query('INSERT INTO "Organization" (id,name,slug,"updatedAt") VALUES ($1,$2,$1,NOW())', [orgId, 'Entreprise de vérification']);
    await client.query('INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,"isSuperAdmin","passwordHash","updatedAt") VALUES ($1,$2,$3,\'Camille\',\'Test\',\'ADMIN\',true,$4,NOW())', [userId, orgId, email, await hashPassword(E2E_PASSWORD)]);
    await client.query('INSERT INTO "Team" (id,"organizationId",name,"managerId") VALUES ($1,$2,\'Atelier de vérification\',$3)', [teamId, orgId, userId]);
    await client.query('UPDATE "User" SET "primaryTeamId"=$1 WHERE id=$2', [teamId, userId]);
    await client.query('INSERT INTO "TeamAttendancePolicy" (id,"organizationId","teamId","effectiveFrom","attendanceEnabled","webClockEnabled","createdById") VALUES ($1,$2,$3,$4,true,true,$5)', [randomUUID(), orgId, teamId, date, userId]);
    const policiesBefore = (await client.query('SELECT row_to_json(p) AS value FROM "TeamAttendancePolicy" p WHERE "teamId"=$1', [teamId])).rows;
    await page.goto('/login');
    await page.getByLabel('Adresse email').fill(email);
    await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
    await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
    await page.waitForURL('**/accueil');
    await page.goto('/admin/fonctionnalites');
    const staticContext = await page.context().browser()!.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState() });
    try {
      const staticPage = await staticContext.newPage();
      await staticPage.goto(page.url());
      await expect(staticPage.getByRole('combobox', { name: 'Choix · Pointage', exact: true, includeHidden: true })).toBeDisabled();
      await expect(staticPage.getByRole('button', { name: 'Pointage uniquement', exact: true, includeHidden: true })).toBeDisabled();
    } finally { await staticContext.close(); }
    await page.getByRole('button', { name: 'Pointage uniquement', exact: true }).click();
    const preview = page.getByRole('region', { name: 'Aperçu du profil', exact: true });
    await expect(preview).toContainText('Désactiver · Planning et cycles');
    expect((await client.query('SELECT id FROM "OrganizationFeatureConfig" WHERE "organizationId"=$1', [orgId])).rowCount).toBe(0);
    await preview.getByRole('button', { name: 'Utiliser ces choix dans le formulaire', exact: true }).click();
    await expect(page.getByRole('combobox', { name: 'Choix · Planning et cycles', exact: true })).toHaveValue('off');
    expect((await client.query('SELECT id FROM "OrganizationFeatureConfig" WHERE "organizationId"=$1', [orgId])).rowCount).toBe(0);
    await save(page);
    expect((await client.query('SELECT "values" FROM "OrganizationFeatureConfig" WHERE "organizationId"=$1', [orgId])).rows[0].values).toMatchObject({ attendance: true, attendance_web: true, team_planning: false, leave_requests: false });
    await expect(page.getByRole('link', { name: 'Poser un congé', exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Planning d’équipe', exact: true })).toHaveCount(0);
    await page.getByRole('combobox', { name: 'Filtrer les fonctionnalités', exact: true }).selectOption('Pointage');
    await expect(page.getByRole('region', { name: 'Fonctionnalités · Planning', exact: true })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Fonctionnalités · Pointage', exact: true })).toBeVisible();
    const reviewChoice = page.getByRole('combobox', { name: 'Choix · Vérification du pointage', exact: true });
    await reviewChoice.selectOption('off');
    await expect(reviewChoice).toHaveValue('off');
    await save(page);
    expect((await client.query('SELECT version,"values" FROM "OrganizationFeatureConfig" WHERE "organizationId"=$1', [orgId])).rows[0]).toMatchObject({ version: 2, values: { attendance: true, attendance_web: true, attendance_review: false } });
    await expect(page.getByRole('combobox', { name: 'Filtrer les fonctionnalités', exact: true })).toHaveValue('Pointage');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') {
      if (await page.locator('html').evaluate((element) => element.classList.contains('dark'))) {
        await page.getByRole('button', { name: 'Passer en mode clair', exact: true }).click();
      }
      await expect(page.locator('html')).not.toHaveClass(/dark/);
      await page.getByRole('region', { name: 'Fonctionnalités · Pointage', exact: true }).screenshot({ path: testInfo.outputPath('features-attendance.png') });
      await page.screenshot({ path: testInfo.outputPath('features-viewport.png') });
      const dark = await page.locator('html').evaluate((element) => element.classList.contains('dark'));
      if (!dark) await page.getByRole('button', { name: 'Passer en mode sombre', exact: true }).click();
      await expect(page.locator('html')).toHaveClass(/dark/);
      await page.getByRole('region', { name: 'Fonctionnalités · Pointage', exact: true }).screenshot({ path: testInfo.outputPath('features-attendance-dark.png') });
      await page.screenshot({ path: testInfo.outputPath('features-viewport-dark.png') });
    }
    await page.goto(`/pointage?teamId=${teamId}`);
    const clock = page.getByRole('region', { name: 'Ma badgeuse', exact: true });
    await clock.getByRole('button', { name: 'Entrée', exact: true }).click();
    await expect(clock.getByText(/Entrée enregistrée à/)).toBeVisible();
    await page.goto(`/admin/fonctionnalites?teamId=${teamId}`);
    const attendanceChoice = page.getByRole('combobox', { name: 'Choix · Pointage', exact: true });
    await expect(attendanceChoice).toHaveValue('inherit');
    await attendanceChoice.selectOption('off');
    await save(page);
    await page.goto(`/pointage?teamId=${teamId}`);
    await clock.getByRole('button', { name: 'Sortie', exact: true }).click();
    await expect(clock.getByText(/Sortie enregistrée à/)).toBeVisible();
    await expect(clock.getByRole('button', { name: 'Entrée', exact: true })).toHaveCount(0);
    expect((await client.query('SELECT kind FROM "AttendancePunch" WHERE "organizationId"=$1 ORDER BY "occurredAt"', [orgId])).rows).toEqual([{ kind: 'IN' }, { kind: 'OUT' }]);
    expect((await client.query('SELECT row_to_json(p) AS value FROM "TeamAttendancePolicy" p WHERE "teamId"=$1', [teamId])).rows).toEqual(policiesBefore);
    await page.goto(`/admin/fonctionnalites?teamId=${teamId}`);
    await attendanceChoice.selectOption('inherit');
    await save(page);
    expect((await client.query('SELECT overrides FROM "TeamFeatureConfig" WHERE "teamId"=$1', [teamId])).rows[0].overrides).not.toHaveProperty('attendance');
    await expect(page.getByRole('combobox', { name: 'Choix · Planning et cycles', exact: true }).locator('option[value="on"]')).toHaveJSProperty('disabled', true);
    await page.goto('/admin/fonctionnalites');
    await page.getByRole('combobox', { name: 'Choix · Planning et cycles', exact: true }).selectOption('inherit');
    await save(page);
    expect((await client.query('SELECT "values" FROM "OrganizationFeatureConfig" WHERE "organizationId"=$1', [orgId])).rows[0].values).not.toHaveProperty('team_planning');
  } finally {
    await client.query('DELETE FROM "AttendancePunch" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "TeamAttendancePolicy" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1', [orgId]);
    await client.query('UPDATE "User" SET "primaryTeamId"=NULL WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "Team" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "User" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "Organization" WHERE id=$1', [orgId]);
  }
});
