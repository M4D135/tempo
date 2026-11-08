import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { addDays, todayISO } from '../../src/lib/dates';
import { defaultTeamPlanningSettings } from '../../src/server/domain/team-planning';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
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
async function noOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
}

test('groupe appliqué en bloc, chevauchement refusé et historique conservé @release @mobile', async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const teamId = `release-groups-${randomUUID()}`;
  const teamName = `Groupes atelier ${testInfo.project.name}`;
  const users = (await client.query<{ id: string; organizationId: string; email: string }>('SELECT id,"organizationId",email FROM "User" WHERE email=ANY($1)', [['manager@tempo.local', 'collaborateur@tempo.local', 'hugo.vincent@tempo.local']])).rows;
  const manager = users.find((user) => user.email === 'manager@tempo.local')!;
  const lea = users.find((user) => user.email === 'collaborateur@tempo.local')!;
  const hugo = users.find((user) => user.email === 'hugo.vincent@tempo.local')!;
  const start = addDays(todayISO(), 60);
  const end = addDays(start, 6);
  const settings = defaultTeamPlanningSettings(start);
  settings.mode = 'CYCLE';
  settings.respectHolidays = false;
  settings.slots = [
    { code: 'M', label: 'Matin', startMinute: 360, endMinute: 840, endDayOffset: 0, breakMinutes: 0 },
    { code: 'A', label: 'Après-midi', startMinute: 840, endMinute: 1320, endDayOffset: 0, breakMinutes: 0 },
    { code: 'N', label: 'Nuit', startMinute: 1320, endMinute: 360, endDayOffset: 1, breakMinutes: 0 },
  ];
  settings.cycle.days = ['M', 'M', 'A', 'A', 'N', 'N', null, null];
  settings.positions[0].minimumBySlot = { M: 0, A: 0, N: 0 };
  try {
    await client.query('INSERT INTO "Team" (id,"organizationId",name,"managerId") VALUES ($1,$2,$3,$4)', [teamId, manager.organizationId, teamName, manager.id]);
    for (const user of [lea, hugo]) await client.query('INSERT INTO "TeamMembership" (id,"teamId","userId") VALUES ($1,$2,$3)', [randomUUID(), teamId, user.id]);
    await client.query('INSERT INTO "TeamPlanningConfig" (id,"organizationId","teamId",version,"effectiveFrom",mode,"timeZone",settings,"createdById","updatedAt") VALUES ($1,$2,$3,1,$4,\'CYCLE\',\'Europe/Paris\',$5,$6,NOW())', [randomUUID(), manager.organizationId, teamId, start, JSON.stringify(settings), manager.id]);
    await login(page, manager.email);
    await page.goto(`/admin/equipes/${teamId}/organisation`);
    await page.getByRole('link', { name: 'Groupes de rotation', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Groupes de rotation', exact: true })).toBeVisible();
    const composition = page.getByRole('region', { name: 'Composition du groupe', exact: true });
    await composition.getByRole('textbox', { name: 'Nom du groupe', exact: true }).fill('Groupe A');
    await composition.getByRole('checkbox', { name: 'Léa Robin', exact: true }).check();
    await composition.getByRole('checkbox', { name: 'Hugo Vincent', exact: true }).check();
    await composition.getByRole('button', { name: 'Créer le groupe', exact: true }).click();
    await expect(page.getByRole('group', { name: 'Choisir un groupe', exact: true }).getByRole('button', { name: /Groupe A/ })).toBeVisible();
    // Sans gestionnaires client, aucune saisie ne doit pouvoir être perdue
    // lorsque React reprend ensuite le formulaire rendu par le serveur.
    const staticContext = await page.context().browser()!.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState() });
    try {
      const staticPage = await staticContext.newPage();
      await staticPage.goto(page.url());
      await expect(staticPage.getByRole('textbox', { name: 'Nom du groupe', exact: true, includeHidden: true })).toBeDisabled();
      await expect(staticPage.getByLabel('Début de la période', { exact: true })).toBeDisabled();
      await expect(staticPage.getByRole('button', { name: 'Appliquer le cycle au groupe', exact: true, includeHidden: true })).toBeDisabled();
    } finally { await staticContext.close(); }
    const application = page.getByRole('region', { name: 'Appliquer le groupe à une période', exact: true });
    await application.getByLabel('Début de la période', { exact: true }).fill(start);
    await application.getByLabel('Fin de la période (facultative)', { exact: true }).fill(end);
    await application.getByRole('combobox', { name: 'Premier jour du cycle pour le groupe', exact: true }).selectOption('5');
    await expect(application.locator(`[data-preview-date="${start}"]`)).toContainText('Nuit');
    await application.getByRole('button', { name: 'Appliquer le cycle au groupe', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Historique des applications de groupes', exact: true }).getByText('Groupe A · 2 personnes', { exact: true })).toBeVisible();
    expect((await client.query<{ userId: string; offset: number }>('SELECT "userId","offset" FROM "TeamCycleAssignment" WHERE "teamId"=$1 ORDER BY "userId"', [teamId])).rows).toEqual([lea.id, hugo.id].sort().map((userId) => ({ userId, offset: 4 })));
    await application.getByLabel('Fin de la période (facultative)', { exact: true }).fill(end);
    await application.getByRole('button', { name: 'Appliquer le cycle au groupe', exact: true }).click();
    await expect(page.getByText(/Aucune affectation du groupe n’a été créée/)).toBeVisible();
    expect((await client.query('SELECT id FROM "TeamRotationApplication" WHERE "teamId"=$1', [teamId])).rowCount).toBe(1);
    // Une période préparée doit survivre à la sauvegarde de la composition.
    const nextStart = addDays(end, 1);
    const nextEnd = addDays(nextStart, 6);
    await application.getByLabel('Début de la période', { exact: true }).fill(nextStart);
    await application.getByLabel('Fin de la période (facultative)', { exact: true }).fill(nextEnd);
    await composition.getByRole('checkbox', { name: 'Hugo Vincent', exact: true }).uncheck();
    await expect(application.getByRole('button', { name: 'Appliquer le cycle au groupe', exact: true })).toBeDisabled();
    await composition.getByRole('button', { name: 'Enregistrer la composition', exact: true }).click();
    await expect(application).toContainText('1 personne dans la composition enregistrée');
    await expect(page.getByRole('region', { name: 'Historique des applications de groupes', exact: true }).getByText('Groupe A · 2 personnes', { exact: true })).toBeVisible();
    await expect(application.getByLabel('Début de la période', { exact: true })).toHaveValue(nextStart);
    await expect(application.getByLabel('Fin de la période (facultative)', { exact: true })).toHaveValue(nextEnd);
    await expect(application.getByRole('combobox', { name: 'Premier jour du cycle pour le groupe', exact: true })).toHaveValue('5');
    await application.getByRole('button', { name: 'Appliquer le cycle au groupe', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Historique des applications de groupes', exact: true }).getByText('Groupe A · 1 personne', { exact: true })).toBeVisible();
    expect((await client.query('SELECT id FROM "TeamCycleAssignment" WHERE "teamId"=$1', [teamId])).rowCount).toBe(3);
    await noOverflow(page);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: testInfo.outputPath('rotation-groups.png'), fullPage: true });
      await page.screenshot({ path: testInfo.outputPath('rotation-groups-viewport.png') });
      await composition.screenshot({ path: testInfo.outputPath('rotation-group-composition.png') });
      await application.screenshot({ path: testInfo.outputPath('rotation-group-application.png') });
      await page.getByRole('button', { name: 'Passer en mode clair', exact: true }).click();
      await expect(page.locator('html')).not.toHaveClass(/dark/);
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await composition.screenshot({ path: testInfo.outputPath('rotation-group-composition-light.png'), animations: 'disabled' });
      await page.getByRole('button', { name: 'Passer en mode sombre', exact: true }).click();
    }
    // Annuler l’archivage conserve les champs saisis et n’écrit rien en base.
    await composition.getByRole('textbox', { name: 'Nom du groupe', exact: true }).fill('Nom encore en préparation');
    let archivePrompt = '';
    page.once('dialog', async (dialog) => { archivePrompt = dialog.message(); await dialog.dismiss(); });
    await composition.getByRole('button', { name: 'Archiver le groupe', exact: true }).click();
    expect(archivePrompt).toContain('modifications ne sont pas enregistrées');
    await expect(composition.getByRole('textbox', { name: 'Nom du groupe', exact: true })).toHaveValue('Nom encore en préparation');
    expect((await client.query('SELECT name,active FROM "TeamRotationGroup" WHERE "teamId"=$1', [teamId])).rows).toEqual([{ name: 'Groupe A', active: true }]);
    await composition.getByRole('textbox', { name: 'Nom du groupe', exact: true }).fill('Groupe A');
    await composition.getByRole('button', { name: 'Archiver le groupe', exact: true }).click();
    await expect(application.getByRole('button', { name: 'Appliquer le cycle au groupe', exact: true })).toBeDisabled();
    await expect(application.getByText('Ce groupe est archivé. Réactivez-le pour préparer une nouvelle période.', { exact: true })).toBeVisible();
    expect((await client.query('SELECT id FROM "TeamCycleAssignment" WHERE "teamId"=$1', [teamId])).rowCount).toBe(3);
  } finally {
    await client.query('DELETE FROM "TeamCycleAssignment" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamRotationApplication" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamRotationGroup" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamPlanningConfig" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "Team" WHERE id=$1', [teamId]);
  }
});
