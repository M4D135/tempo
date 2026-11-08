import { randomUUID } from 'node:crypto';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import pg from 'pg';
import { hashPassword } from '../../src/server/auth-password';
import { addDays, todayISO } from '../../src/lib/dates';
import { E2E_PASSWORD, projectBaseUrl, projectDatabaseUrl } from './environment';

let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({
    connectionString: projectDatabaseUrl(testInfo.project.name),
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
  });
  await client.connect();
});
test.afterAll(async () => { await client?.end(); });
async function login(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
}

test('relève : publication du texte enregistré, versions lues et renouvellement daté @release @mobile', async ({ page, browser }, testInfo) => {
  test.setTimeout(90_000);
  page.setDefaultTimeout(15_000);
  page.setDefaultNavigationTimeout(20_000);
  const step = <T,>(name: string, run: () => Promise<T>) => test.step(name, async () => {
    console.info(`[relève] ${name}`);
    return run();
  }, { timeout: 20_000 });
  let bodyFailed = false;
  const org = `release-handover-${randomUUID()}`;
  const adminId = randomUUID(); const userId = randomUUID(); const teamId = randomUUID(); const skillId = randomUUID();
  const adminEmail = `handover-admin-${randomUUID()}@tempo.test`; const userEmail = `handover-user-${randomUUID()}@tempo.test`;
  const today = todayISO('Europe/Paris');
  let readerContext: BrowserContext | undefined;
  try {
    const password = await hashPassword(E2E_PASSWORD);
    await client.query('INSERT INTO "Organization" (id,name,slug,"updatedAt") VALUES ($1,\'Entreprise de relève synthétique\',$1,NOW())', [org]);
    for (const [id, email, firstName, admin] of [[adminId, adminEmail, 'Alex', true], [userId, userEmail, 'Camille', false]] as const) {
      await client.query('INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,"isSuperAdmin","passwordHash","updatedAt") VALUES ($1,$2,$3,$4,\'Vérification\',$5::"Role",$6,$7,NOW())', [id, org, email, firstName, admin ? 'ADMIN' : 'EMPLOYEE', admin, password]);
    }
    await client.query('INSERT INTO "Team" (id,"organizationId",name,"managerId") VALUES ($1,$2,\'Atelier de relève\',$3)', [teamId, org, adminId]);
    await client.query('UPDATE "User" SET "primaryTeamId"=$1 WHERE "organizationId"=$2', [teamId, org]);
    await client.query('INSERT INTO "UserPermissionOverride" (id,"userId",permission,effect,"updatedAt") VALUES ($1,$2,\'calendar.view.team\',\'ALLOW\',NOW())', [randomUUID(), userId]);
    await client.query('INSERT INTO "OrganizationFeatureConfig" (id,"organizationId","values","updatedAt") VALUES ($1,$2,$3::jsonb,NOW())', [randomUUID(), org, JSON.stringify({ shift_handovers: true })]);
    await client.query('INSERT INTO "Skill" (id,"organizationId",name) VALUES ($1,$2,\'Habilitation de vérification\')', [skillId, org]);
    await client.query('INSERT INTO "UserSkill" ("userId","skillId") VALUES ($1,$2)', [userId, skillId]);
    await step('Connexion administrateur', () => login(page, adminEmail));
    await page.goto(`/releve?teamId=${teamId}&date=${today}`);
    await page.getByRole('button', { name: 'Nouvelle relève', exact: true }).click();
    const create = page.getByRole('form', { name: 'Nouvelle relève', exact: true });
    await create.getByLabel('Titre', { exact: true }).fill('Passage du matin');
    await create.getByLabel('Consignes', { exact: true }).fill('Contrôler le voyant fictif.');
    await create.getByLabel('Actions à reprendre', { exact: true }).fill('Relever la valeur au prochain service.');
    await step('Enregistrer le premier brouillon', () => create.getByRole('button', { name: 'Enregistrer le brouillon', exact: true }).click());
    await step('Afficher le brouillon enregistré', () => expect(page.getByText('Brouillon non publié', { exact: true })).toBeVisible());
    expect((await client.query('SELECT id FROM "ShiftHandoverRevision" WHERE "handoverId" IN (SELECT id FROM "ShiftHandover" WHERE "organizationId"=$1)', [org])).rowCount).toBe(0);
    const editor = page.getByRole('form', { name: 'Modifier la relève', exact: true });
    await step('Modifier les consignes enregistrées', () => editor.getByLabel('Consignes', { exact: true }).fill('Contrôler le voyant fictif et le signal de test.'));
    await expect(page.getByRole('button', { name: 'Publier la version 1', exact: true })).toBeDisabled();
    await step('Enregistrer la modification du brouillon', () => editor.getByRole('button', { name: 'Enregistrer le brouillon', exact: true }).click());
    await expect(page.getByRole('region', { name: 'Texte à publier version 2', exact: true })).toContainText('et le signal de test.');
    await step('Publier la version 2', () => page.getByRole('button', { name: 'Publier la version 2', exact: true }).click());
    await expect(page.getByRole('region', { name: 'Version publiée 2', exact: true })).toBeVisible();
    readerContext = await step('Ouvrir le contexte du collaborateur', () => browser.newContext({ baseURL: projectBaseUrl(testInfo.project.name), viewport: page.viewportSize() ?? undefined }));
    const reader = await readerContext.newPage();
    reader.setDefaultTimeout(15_000);
    reader.setDefaultNavigationTimeout(20_000);
    await step('Connexion collaborateur', () => login(reader, userEmail));
    await reader.goto(`/releve?teamId=${teamId}&date=${today}`);
    const read2 = reader.getByRole('region', { name: 'Version publiée 2', exact: true });
    await expect(read2).toContainText('Contrôler le voyant fictif et le signal de test.');
    expect((await client.query('SELECT "userId" FROM "ShiftHandoverRead" WHERE "userId"=$1', [userId])).rowCount).toBe(0);
    await read2.getByRole('checkbox').check();
    await step('Confirmer la lecture de la version 2', () => read2.getByRole('button', { name: 'Confirmer ma lecture de la version 2', exact: true }).click());
    await expect(read2.getByRole('status')).toContainText('Lecture de cette version confirmée');
    await page.getByText('Préparer une nouvelle version', { exact: true }).click();
    await editor.getByLabel('Incidents', { exact: true }).fill('Incident fictif résolu, contrôle restant au prochain service.');
    await step('Enregistrer la modification du brouillon', () => editor.getByRole('button', { name: 'Enregistrer le brouillon', exact: true }).click());
    await step('Publier la nouvelle version 3', () => page.getByRole('button', { name: 'Publier la version 3', exact: true }).click());
    await expect(page.getByRole('region', { name: 'Version publiée 3', exact: true })).toBeVisible();
    await reader.reload();
    const read3 = reader.getByRole('region', { name: 'Version publiée 3', exact: true });
    await expect(read3.getByRole('checkbox')).not.toBeChecked();
    await expect(read3.getByRole('button', { name: 'Confirmer ma lecture de la version 3', exact: true })).toBeDisabled();
    await reader.getByText('Versions précédentes (1)', { exact: true }).click();
    await expect(reader.getByRole('region', { name: 'Version publiée 2', exact: true })).toContainText('Lecture de cette version confirmée');
    expect((await client.query('SELECT "revisionId" FROM "ShiftHandoverRead" WHERE "userId"=$1', [userId])).rowCount).toBe(1);
    await expect.poll(() => reader.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await reader.screenshot({ path: testInfo.outputPath('shift-handover-reader.png'), fullPage: true });

    await step('Ouvrir les qualifications datées', () => page.goto('/admin/competences'));
    const qualification = page.locator(`#qualification-${userId}-${skillId}`);
    await qualification.locator('summary').first().click();
    await qualification.getByRole('checkbox', { name: 'Qualification sans limite de date', exact: true }).uncheck();
    await qualification.getByLabel('Début de validité', { exact: true }).fill(addDays(today, -2));
    await qualification.getByLabel('Fin de validité', { exact: true }).fill(addDays(today, 7));
    await step('Enregistrer la validité de la qualification', () => qualification.getByRole('button', { name: 'Enregistrer la validité', exact: true }).click());
    await expect.poll(async () => (await client.query('SELECT version FROM "UserSkill" WHERE "userId"=$1 AND "skillId"=$2', [userId, skillId])).rows[0].version).toBe(2);
    await page.getByRole('combobox', { name: 'Afficher', exact: true }).selectOption('soon');
    await expect(qualification).toBeVisible();
    await expect(qualification).toContainText('Valable jusqu’au');
    expect((await client.query('SELECT version,validity FROM "UserSkillRevision" WHERE "userId"=$1 AND "skillId"=$2 ORDER BY version', [userId, skillId])).rows).toEqual([{ version: 1, validity: null }, { version: 2, validity: [{ startsOn: addDays(today, -2), endsOn: addDays(today, 7) }] }]);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await page.getByRole('region', { name: 'Validité et renouvellement des compétences', exact: true }).screenshot({ path: testInfo.outputPath('skills-validity.png') });
  } catch (error) {
    bodyFailed = true;
    throw error;
  } finally {
    // Libérer les données synthétiques avant une fermeture de contexte navigateur
    // éventuellement lente. Une panne de nettoyage ne masque pas l'étape fautive.
    try {
    await client.query('DELETE FROM "ShiftHandover" WHERE "organizationId"=$1', [org]);
    await client.query('DELETE FROM "UserSkillRevision" WHERE "organizationId"=$1', [org]);
    await client.query('DELETE FROM "Skill" WHERE "organizationId"=$1', [org]);
    await client.query('DELETE FROM "Notification" WHERE "userId" IN (SELECT id FROM "User" WHERE "organizationId"=$1)', [org]);
    await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1', [org]);
    await client.query('UPDATE "User" SET "primaryTeamId"=NULL WHERE "organizationId"=$1', [org]);
    await client.query('DELETE FROM "Team" WHERE "organizationId"=$1', [org]);
    await client.query('DELETE FROM "User" WHERE "organizationId"=$1', [org]);
    await client.query('DELETE FROM "Organization" WHERE id=$1', [org]);
    } catch (cleanupError) {
      if (!bodyFailed) throw cleanupError;
      console.error('[relève] Nettoyage SQL incomplet après échec du parcours.');
    } finally {
      if (readerContext) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([readerContext.close(), new Promise<void>((resolve) => { timer = setTimeout(resolve, 5_000); })]);
        } catch { /* Le runner peut avoir fermé le contexte après un échec. */ }
        finally { if (timer) clearTimeout(timer); }
      }
    }
  }
});
