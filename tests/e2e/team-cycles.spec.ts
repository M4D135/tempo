import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { addDays, todayISO } from '../../src/lib/dates';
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
async function expectSettingsDisabledBeforeHydration(page: Page, teamId: string, hasAssignments = false) {
  const context = await page.context().browser()!.newContext({
    javaScriptEnabled: false,
    storageState: await page.context().storageState(),
  });
  try {
    const serverPage = await context.newPage();
    await serverPage.goto(new URL(`/admin/equipes/${teamId}/organisation`, page.url()).href);
    await expect(serverPage.getByLabel('Applicable à partir du')).toBeDisabled();
    await expect(serverPage.getByRole('button', { name: 'Exemple 3×8', exact: true, includeHidden: true })).toBeDisabled();
    await expect(serverPage.getByRole('button', { name: 'Enregistrer une révision datée', exact: true, includeHidden: true })).toBeDisabled();
    if (hasAssignments) {
      await expect(serverPage.getByLabel('Début d’affectation', { exact: true })).toBeDisabled();
      await expect(serverPage.getByRole('button', { name: 'Ajouter l’affectation', exact: true, includeHidden: true })).toBeDisabled();
      const finishButtons = serverPage.getByRole('button', { name: 'Terminer', exact: true, includeHidden: true });
      await expect(finishButtons).toHaveCount(2);
      for (const control of await finishButtons.all()) await expect(control).toBeDisabled();
      await serverPage.goto(new URL(`/planning-equipe?equipe=${teamId}`, page.url()).href);
      await expect(serverPage.getByRole('region', { name: 'Planning publié', exact: true, includeHidden: true })).toHaveCount(1);
      await expect(serverPage.getByLabel('Début du brouillon', { exact: true })).toBeDisabled();
      await expect(serverPage.getByLabel('Fin du brouillon', { exact: true })).toBeDisabled();
      await expect(serverPage.getByRole('button', { name: 'Générer un brouillon', exact: true, includeHidden: true })).toBeDisabled();
      await expect(serverPage.getByRole('button', { name: 'Reprendre le publié en brouillon', exact: true, includeHidden: true })).toBeDisabled();
    }
  } finally { await context.close(); }
}

test('cycle 3×8 préparé, affectations décalées et rotation publiée @release @mobile', async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const teamId = `release-cycle-${randomUUID()}`;
  const teamName = `Rotation atelier ${testInfo.project.name}`;
  const users = (await client.query<{ id: string; organizationId: string; email: string }>('SELECT id,"organizationId",email FROM "User" WHERE email=ANY($1)', [['manager@tempo.local', 'collaborateur@tempo.local', 'hugo.vincent@tempo.local']])).rows;
  const manager = users.find((user) => user.email === 'manager@tempo.local')!;
  const lea = users.find((user) => user.email === 'collaborateur@tempo.local')!;
  const hugo = users.find((user) => user.email === 'hugo.vincent@tempo.local')!;
  const absences = (await client.query<{ startDate: string; endDate: string }>('SELECT "startDate","endDate" FROM "LeaveRequest" WHERE "userId"=ANY($1) AND status IN (\'APPROVED\',\'PENDING\',\'CHANGES_REQUESTED\',\'CANCELLATION_PENDING\',\'SHORTEN_PENDING\')', [[lea.id, hugo.id]])).rows;
  let start = addDays(todayISO(), 45);
  for (let i = 0; i < 365 && absences.some((absence) => absence.startDate <= addDays(start, 14) && absence.endDate >= start); i++) start = addDays(start, 1);
  const end = addDays(start, 13);
  try {
    await client.query('INSERT INTO "Team" (id,"organizationId",name,"managerId") VALUES ($1,$2,$3,$4)', [teamId, manager.organizationId, teamName, manager.id]);
    for (const user of [lea, hugo]) await client.query('INSERT INTO "TeamMembership" (id,"teamId","userId") VALUES ($1,$2,$3)', [randomUUID(), teamId, user.id]);
    await login(page, manager.email);
    await expectSettingsDisabledBeforeHydration(page, teamId);
    await page.goto(`/admin/equipes/${teamId}/organisation`);
    await expect(page.getByLabel('Applicable à partir du')).toBeEnabled();
    await page.getByLabel('Applicable à partir du').fill(start);
    await page.getByLabel('Nom du poste', { exact: true }).fill('Conduite atelier');
    await page.getByLabel('Alerte si repos inférieur à (heures)').fill('13');
    await page.getByLabel('Alerte de volume hebdomadaire (heures)').fill('40');
    await page.getByRole('combobox', { name: 'Sous-effectif confirmé', exact: true }).selectOption('BLOCK');
    await page.getByRole('button', { name: 'Exemple 3×8', exact: true }).click();
    await expect(page.getByRole('combobox', { name: 'Organisation', exact: true })).toHaveValue('OFFICE');
    await page.getByRole('button', { name: 'Appliquer au formulaire', exact: true }).click();
    await expect(page.getByLabel('Applicable à partir du')).toHaveValue(start);
    await expect(page.getByLabel('Date de référence du jour 1')).toHaveValue(start);
    const morningStart = page.getByRole('group', { name: 'Créneau M', exact: true }).getByLabel('Début', { exact: true });
    await morningStart.fill('05:30');
    await expect(morningStart).toBeFocused();
    await morningStart.fill('');
    await expect(morningStart).toHaveValue('');
    await morningStart.fill('06:00');
    await expect(morningStart).toBeFocused();
    await expect(page.getByLabel('Nom du poste', { exact: true })).toHaveValue('Conduite atelier');
    await expect(page.getByLabel('Alerte si repos inférieur à (heures)')).toHaveValue('13');
    await expect(page.getByLabel('Alerte de volume hebdomadaire (heures)')).toHaveValue('40');
    await expect(page.getByRole('combobox', { name: 'Sous-effectif confirmé', exact: true })).toHaveValue('BLOCK');
    await page.getByLabel('Respecter les jours fériés du site de chacun').uncheck();
    for (const label of ['Minimum · Matin', 'Minimum · Après-midi', 'Minimum · Nuit']) await page.getByLabel(label, { exact: true }).fill('0');
    const preview = page.getByRole('region', { name: 'Aperçu daté de la rotation', exact: true });
    await expect(preview.locator('[data-preview-date]')).toHaveCount(14);
    await expect(preview.locator('[data-preview-date]').first()).toHaveAttribute('data-preview-date', start);
    await expect(preview.locator(`[data-preview-date="${addDays(start, 4)}"]`)).toContainText('Nuit');
    expect((await client.query('SELECT id FROM "TeamPlanningConfig" WHERE "teamId"=$1', [teamId])).rowCount).toBe(0);
    await noOverflow(page);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') {
      await preview.screenshot({ path: testInfo.outputPath('cycle-preview.png') });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: testInfo.outputPath('cycle-settings.png'), fullPage: true });
      const wasDark = await page.locator('html').evaluate((element) => element.classList.contains('dark'));
      if (wasDark) await page.getByRole('button', { name: 'Passer en mode clair', exact: true }).click();
      await page.screenshot({ path: testInfo.outputPath('cycle-settings-light.png'), fullPage: true });
      if (wasDark) await page.getByRole('button', { name: 'Passer en mode sombre', exact: true }).click();
    }
    await page.getByRole('button', { name: 'Enregistrer une révision datée', exact: true }).click();
    await expect(page.getByText('Version 1 · Cycle', { exact: false })).toBeVisible();
    for (const [user, firstDay] of [[lea, 'Jour 5 · Nuit'], [hugo, 'Jour 1 · Matin']] as const) {
      await page.getByRole('combobox', { name: 'Collaborateur', exact: true }).selectOption(user.id);
      await page.getByLabel('Début d’affectation', { exact: true }).fill(start);
      await page.getByLabel('Fin (facultative)', { exact: true }).fill(end);
      await page.getByRole('combobox', { name: 'Jour du cycle au début de l’affectation', exact: true }).selectOption({ label: firstDay });
      const assignmentPreview = page.getByRole('region', { name: 'Aperçu de l’affectation', exact: true });
      await expect(assignmentPreview.locator(`[data-preview-date="${start}"]`)).toContainText(user.id === lea.id ? 'Nuit' : 'Matin');
      await page.getByRole('button', { name: 'Ajouter l’affectation', exact: true }).click();
      await expect.poll(async () => (await client.query('SELECT id FROM "TeamCycleAssignment" WHERE "teamId"=$1 AND "userId"=$2', [teamId, user.id])).rowCount).toBe(1);
      await expect(page.getByRole('button', { name: 'Ajouter l’affectation', exact: true })).toBeEnabled();
    }
    const assignments = (await client.query<{ userId: string; offset: number }>('SELECT "userId","offset" FROM "TeamCycleAssignment" WHERE "teamId"=$1', [teamId])).rows;
    expect(assignments.find((assignment) => assignment.userId === lea.id)?.offset).toBe(4);
    expect(assignments.find((assignment) => assignment.userId === hugo.id)?.offset).toBe(0);
    await expectSettingsDisabledBeforeHydration(page, teamId, true);
    await page.goto(`/planning-equipe?equipe=${teamId}&debut=${start}&fin=${end}`);
    await page.getByRole('button', { name: 'Générer un brouillon', exact: true }).click();
    const draft = page.getByRole('region', { name: `Brouillon du ${start}`, exact: true });
    await draft.getByRole('button', { name: 'Simuler avant publication', exact: true }).click();
    await expect(draft.getByText(/Aucun point bloquant/)).toBeVisible();
    const warnings = draft.getByRole('checkbox', { name: /J’ai vérifié/ });
    const publish = draft.getByRole('button', { name: 'Publier ce planning', exact: true });
    if (await warnings.count()) {
      await warnings.check();
      // La coche seule ne suffit pas : l’exception doit être explicitement motivée.
      await expect(publish).toBeDisabled();
      await draft.getByRole('textbox', { name: /Motif d’acceptation des avertissements/ }).fill('Cycle 3×8 synthétique : les dépassements de volume affichés sont vérifiés pour cette simulation de test.');
    }
    await expect(publish).toBeEnabled();
    await publish.click();
    await expect(draft).toHaveCount(0);
    const rotation = page.getByRole('region', { name: 'Rotation publiée par personne', exact: true });
    await expect(rotation.getByText('Léa Robin', { exact: true })).toBeVisible();
    await expect(rotation.getByText('Fin le lendemain').first()).toBeVisible();
    await rotation.getByLabel('Rechercher dans la rotation', { exact: true }).fill('lea');
    await expect(rotation.getByText('Hugo Vincent', { exact: true })).toHaveCount(0);
    await rotation.getByRole('button', { name: 'Sept jours suivants', exact: true }).click();
    await expect(rotation.getByRole('button', { name: 'Sept jours précédents', exact: true })).toBeEnabled();
    await noOverflow(page);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await rotation.screenshot({ path: testInfo.outputPath('rotation-published.png') });
    const firstNight = (await client.query<{ slotCode: string; endDayOffset: number }>('SELECT "slotCode","endDayOffset" FROM "TeamShift" WHERE "teamId"=$1 AND "userId"=$2 AND date=$3 AND active', [teamId, lea.id, start])).rows;
    expect(firstNight).toEqual([{ slotCode: 'N', endDayOffset: 1 }]);
    await page.context().clearCookies();
    await login(page, lea.email);
    await page.goto(`/planning-equipe?equipe=${teamId}&debut=${start}&fin=${end}`);
    await expect(page.getByRole('button', { name: 'Générer un brouillon', exact: true })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Rotation publiée par personne', exact: true }).getByText('Léa Robin', { exact: true })).toBeVisible();
    await noOverflow(page);
  } finally {
    await client.query('DELETE FROM "Notification" WHERE "actionUrl" LIKE $1', [`%${teamId}%`]);
    await client.query('DELETE FROM "TeamShift" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamPlanningDraft" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamCycleAssignment" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamPlanningConfig" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "Team" WHERE id=$1', [teamId]);
  }
});
