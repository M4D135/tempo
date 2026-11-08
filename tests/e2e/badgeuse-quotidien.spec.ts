import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import pg from 'pg';
import { addDays, todayISO } from '../../src/lib/dates';
import { E2E_PASSWORD, projectBaseUrl, projectDatabaseUrl } from './environment';

let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
test.afterAll(async () => { await client?.end(); });
async function login(page: Page, email: string) {
  page.setDefaultTimeout(15_000);
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
}
async function noOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
}
async function readSuccessColors(target: Locator) {
  return target.evaluate((element) => {
    const token = getComputedStyle(element).getPropertyValue('--success').trim();
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none';
    probe.style.color = token;
    document.body.append(probe);
    const expected = getComputedStyle(probe).color;
    probe.remove();
    // Les descendants peuvent conserver une couleur héritée lors d'une bascule :
    // contrôler aussi le texte et les icônes, pas seulement le fond du conteneur.
    const colors = [element, ...element.querySelectorAll('*')].map((node) => ({
      tag: node.tagName.toLowerCase(), color: getComputedStyle(node).color,
    }));
    return { dark: document.documentElement.classList.contains('dark'), token, expected, background: getComputedStyle(element).backgroundColor, colors };
  });
}
async function captureStableLight(page: Page, target: Locator, name: string, testInfo: TestInfo) {
  const before = await readSuccessColors(target);
  if (before.dark) await page.getByRole('button', { name: 'Passer en mode clair', exact: true }).click();
  const afterToggle = await readSuccessColors(target);
  let afterCss = afterToggle;
  let afterPaint: typeof afterToggle | null = null;
  try {
    await expect.poll(async () => {
      afterCss = await readSuccessColors(target);
      return !afterCss.dark && !!afterCss.token && afterCss.colors.every((node) => node.color === afterCss.expected);
    }, { message: 'Le texte et les icônes de confirmation doivent utiliser la couleur du thème clair.' }).toBe(true);
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    afterPaint = await readSuccessColors(target);
    expect(afterPaint.colors.every((node) => node.color === afterPaint!.expected)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`${name}.png`), fullPage: true });
  } finally {
    await testInfo.attach(`${name}-theme-colors.json`, { body: Buffer.from(JSON.stringify({ before, afterToggle, afterCss, afterPaint }, null, 2)), contentType: 'application/json' });
    if (before.dark) await page.getByRole('button', { name: 'Passer en mode sombre', exact: true }).click();
  }
}

test('badgeuse, réponse perdue, état équipe et correction historique @release @mobile', async ({ page, context }, testInfo) => {
  test.setTimeout(90_000);
  const teamId = `release-daily-clock-${randomUUID()}`;
  const teamName = `Atelier Tempo ${testInfo.project.name}`;
  const users = (await client.query<{ id: string; organizationId: string; email: string }>('SELECT id, "organizationId", email FROM "User" WHERE email = ANY($1)', [['manager@tempo.local', 'collaborateur@tempo.local', 'hugo.vincent@tempo.local']])).rows;
  const manager = users.find((user) => user.email === 'manager@tempo.local')!;
  const employee = users.find((user) => user.email === 'collaborateur@tempo.local')!;
  const today = todayISO();
  const yesterday = addDays(today, -1);
  const managerContext = await context.browser()!.newContext({ baseURL: projectBaseUrl(testInfo.project.name), locale: 'fr-FR', timezoneId: 'Europe/Paris', viewport: page.viewportSize() ?? undefined });
  try {
    await client.query('INSERT INTO "Team" (id,"organizationId",name,"managerId") VALUES ($1,$2,$3,$4)', [teamId, manager.organizationId, teamName, manager.id]);
    for (const person of users.filter((user) => user.id !== manager.id)) await client.query('INSERT INTO "TeamMembership" (id,"teamId","userId") VALUES ($1,$2,$3)', [randomUUID(), teamId, person.id]);
    await login(page, manager.email);
    await page.goto(`/admin/badgeuses?teamId=${teamId}`);
    await page.getByLabel('Applicable à partir du').fill(addDays(today, -2));
    await page.getByLabel('Heure de changement de journée', { exact: false }).fill('00:00');
    await page.getByLabel('Activer le pointage pour l’équipe').check();
    await page.getByLabel('Autoriser le pointage personnel sur le web').check();
    await page.getByRole('button', { name: 'Enregistrer une nouvelle révision' }).click();
    await expect(page.getByText(/Dernière révision : 1/)).toBeVisible();
    await page.getByLabel('Applicable à partir du').fill(addDays(today, 1));
    await page.getByLabel('Heure de changement de journée', { exact: false }).fill('04:00');
    await page.getByLabel('Activer le pointage pour l’équipe').uncheck();
    await page.getByRole('button', { name: 'Enregistrer une nouvelle révision' }).click();
    await expect(page.getByText(/Dernière révision : 2/)).toBeVisible();
    await expect(page.getByRole('region', { name: 'Règle actuellement en vigueur' }).getByText('Badgeuse activée', { exact: true })).toBeVisible();
    expect((await client.query<{ workDayStartMinutes: number }>('SELECT "workDayStartMinutes" FROM "TeamAttendancePolicy" WHERE "teamId"=$1 AND version=2', [teamId])).rows[0].workDayStartMinutes).toBe(240);
    await noOverflow(page);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await page.screenshot({ path: testInfo.outputPath('badgeuse-settings.png'), fullPage: true });
    await page.context().clearCookies();
    await login(page, employee.email);
    await page.goto(`/pointage?teamId=${teamId}`);
    await expect(page.getByRole('heading', { name: 'Badgeuse', exact: true })).toBeVisible();
    const badgeuse = page.getByRole('region', { name: 'Ma badgeuse', exact: true });
    let responseLost = false;
    await page.route('**/pointage*', async (route) => {
      if (!responseLost && route.request().method() === 'POST' && route.request().headers()['next-action']) {
        responseLost = true;
        await route.fetch(); // Le serveur enregistre, puis sa réponse n’arrive pas au navigateur.
        await route.abort('failed');
      } else await route.continue();
    });
    await badgeuse.getByRole('button', { name: 'Entrée', exact: true }).click();
    await expect(badgeuse.getByRole('button', { name: 'Vérifier et réessayer la même action' })).toBeVisible();
    expect(responseLost).toBe(true);
    expect((await client.query('SELECT id FROM "AttendancePunch" WHERE "teamId"=$1', [teamId])).rowCount).toBe(1);
    await badgeuse.getByRole('button', { name: 'Vérifier et réessayer la même action' }).click();
    await expect(badgeuse.getByText(/aucun doublon/)).toBeVisible();
    expect((await client.query('SELECT id FROM "AttendancePunch" WHERE "teamId"=$1', [teamId])).rowCount).toBe(1);
    await badgeuse.getByRole('button', { name: 'Pause', exact: true }).click();
    await expect(badgeuse.getByText('En pause', { exact: true })).toBeVisible();
    await expect(badgeuse.getByText(/Confirmé par le serveur/)).toBeVisible();
    await noOverflow(page);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: testInfo.outputPath('badgeuse-personal.png'), fullPage: true });
      await page.screenshot({ path: testInfo.outputPath('badgeuse-viewport.png') });
      await captureStableLight(page, badgeuse.getByRole('status').filter({ hasText: 'Confirmé par le serveur' }), 'badgeuse-light', testInfo);
    }
    const managerPage = await managerContext.newPage();
    await login(managerPage, manager.email);
    await managerPage.goto(`/equipe-maintenant?teamId=${teamId}`);
    await expect(managerPage.getByRole('heading', { name: 'Suivi d’équipe', exact: true })).toBeVisible();
    const people = managerPage.getByRole('region', { name: 'Situation des personnes' });
    await expect(people.getByText('En pause', { exact: true })).toBeVisible();
    await expect(people.getByText('Prévu non publié', { exact: true })).toBeVisible();
    await managerPage.getByLabel('Rechercher une personne').fill('lea');
    await managerPage.getByRole('combobox', { name: 'État', exact: true }).selectOption('BREAK');
    await expect(people.getByRole('heading', { name: 'Léa Robin' })).toBeVisible();
    await expect(people.getByRole('heading', { name: 'Hugo Vincent' })).toHaveCount(0);
    await noOverflow(managerPage);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') {
      await managerPage.screenshot({ path: testInfo.outputPath('team-now-filtered.png'), fullPage: true });
      await captureStableLight(managerPage, managerPage.locator('#corrections').getByText('Aucune correction à traiter.', { exact: true }), 'team-now-light', testInfo);
    }
    await badgeuse.getByRole('button', { name: 'Reprise', exact: true }).click();
    await badgeuse.getByRole('button', { name: 'Sortie', exact: true }).click();
    await expect(badgeuse.getByText('Hors service', { exact: true })).toBeVisible();
    expect((await client.query<{ kind: string }>('SELECT kind FROM "AttendancePunch" WHERE "teamId"=$1 ORDER BY "occurredAt"', [teamId])).rows.map((row) => row.kind)).toEqual(['IN', 'BREAK_START', 'BREAK_END', 'OUT']);
    await page.goto(`/pointage?teamId=${teamId}&date=${yesterday}`);
    await expect(page.getByRole('region', { name: 'Ma badgeuse' }).getByText(/La journée consultée plus bas/)).toBeVisible();
    await page.getByText('Proposer une correction justifiée', { exact: true }).click();
    await page.getByLabel('Justification', { exact: true }).fill('Correction synthétique de la journée précédente pour vérifier le suivi.');
    await page.getByRole('button', { name: 'Transmettre au responsable' }).click();
    await expect(page.getByRole('heading', { name: 'Correction en attente', exact: true })).toBeVisible();
    await managerPage.goto(`/equipe-maintenant?teamId=${teamId}#corrections`);
    await managerPage.getByRole('button', { name: 'Actualiser', exact: true }).click();
    const queue = managerPage.locator('#corrections');
    await expect(queue.getByText('Léa Robin', { exact: true })).toBeVisible();
    await expect(queue.getByRole('link', { name: 'Examiner la correction' })).toHaveAttribute('href', new RegExp(`date=${yesterday}`));
    await queue.getByRole('link', { name: 'Examiner la correction' }).click();
    await expect(managerPage.getByRole('region', { name: 'Ma badgeuse' })).toHaveCount(0);
    await managerPage.getByRole('button', { name: 'Approuver la correction', exact: true }).click();
    await expect(managerPage.getByRole('heading', { name: 'Correction approuvée', exact: true })).toBeVisible();
    expect((await client.query('SELECT id FROM "AttendancePunch" WHERE "teamId"=$1', [teamId])).rowCount).toBe(4);
  } finally {
    await client.query('DELETE FROM "Notification" WHERE "actionUrl" LIKE $1', [`%${teamId}%`]);
    await client.query('DELETE FROM "AttendanceDayApproval" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "AttendanceCorrection" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "AttendancePunch" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamAttendancePolicy" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "Team" WHERE id=$1', [teamId]);
    await managerContext.close();
  }
});
