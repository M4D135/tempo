import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { addDays, isoWeekday, todayISO } from '../../src/lib/dates';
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

test('ancien connecteur externe de badgeuse retiré @release', async ({ request }) => {
  const response = await request.post('/api/v1/time-clock/events', {
    maxRedirects: 0,
    headers: { Authorization: `Bearer tc_${'x'.repeat(43)}` }, // Jeton fictif, aucun appareil réel.
    data: { eventId: `retired-${randomUUID()}`, badge: 'BADGE_SYNTHETIQUE_RETRAIT', kind: 'IN', occurredAt: new Date().toISOString() },
  });
  expect(response.status()).toBe(404);
});

test('organisation bureau, simulation et publication partagées avec le salarié @release @mobile', async ({ page }, testInfo) => {
  const teamId = `release-planning-${randomUUID()}`;
  const name = `Équipe planning ${testInfo.project.name}`;
  const users = (await client.query<{ id: string; organizationId: string; email: string }>(
    'SELECT id, "organizationId", email FROM "User" WHERE email = ANY($1)',
    [['manager@tempo.local', 'collaborateur@tempo.local', 'hugo.vincent@tempo.local']],
  )).rows;
  const manager = users.find((user) => user.email === 'manager@tempo.local')!;
  const people = users.filter((user) => user.id !== manager.id);
  const holidays = new Set((await client.query<{ date: string }>('SELECT date FROM "Holiday"')).rows.map((row) => row.date));
  const absences = (await client.query<{ startDate: string; endDate: string }>(
    'SELECT "startDate", "endDate" FROM "LeaveRequest" WHERE "userId" = ANY($1) AND status IN (\'APPROVED\', \'PENDING\', \'CHANGES_REQUESTED\', \'CANCELLATION_PENDING\', \'SHORTEN_PENDING\')', [people.map((person) => person.id)],
  )).rows;
  let date = addDays(todayISO(), 20);
  for (let i = 0; i < 365; i++, date = addDays(date, 1)) {
    if (isoWeekday(date) <= 5 && !holidays.has(date) && !absences.some((absence) => absence.startDate <= date && absence.endDate >= date)) break;
  }
  try {
    await client.query('INSERT INTO "Team" (id, "organizationId", name, "managerId") VALUES ($1,$2,$3,$4)', [teamId, manager.organizationId, name, manager.id]);
    for (const person of people) await client.query('INSERT INTO "TeamMembership" (id,"teamId","userId") VALUES ($1,$2,$3)', [randomUUID(), teamId, person.id]);
    await login(page, manager.email);
    await page.goto(`/admin/equipes/${teamId}/organisation`);
    await expect(page.getByRole('heading', { name: `Organisation · ${name}` })).toBeVisible();
    await page.getByLabel('Applicable à partir du').fill(date);
    await page.getByRole('button', { name: 'Enregistrer une révision datée' }).click();
    await expect(page.getByText('Version 1 · Bureau', { exact: false })).toBeVisible();
    await noOverflow(page);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await page.evaluate(() => window.scrollTo(0, 0));
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await page.screenshot({ path: testInfo.outputPath('team-settings.png'), fullPage: true });
    await page.goto(`/planning-equipe?equipe=${teamId}&debut=${date}&fin=${date}`);
    await page.getByRole('button', { name: 'Générer un brouillon' }).click();
    const draft = page.getByRole('region', { name: `Brouillon du ${date}` });
    await expect(draft).toBeVisible();
    await draft.getByRole('button', { name: 'Simuler avant publication' }).click();
    await expect(draft.getByText(/Aucun point bloquant/)).toBeVisible();
    await expect(draft.getByText(/4 créneaux · 14 h planifiées/)).toBeVisible();
    await draft.getByRole('button', { name: 'Publier ce planning' }).click();
    await expect(draft).toHaveCount(0);
    const published = page.getByRole('region', { name: 'Planning publié', exact: true });
    await expect(published.locator('[data-shift-id]')).toHaveCount(4);
    const rows = await client.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM "TeamShift" WHERE "teamId"=$1 AND active=true', [teamId]);
    expect(rows.rows[0].count).toBe(4);
    await noOverflow(page);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await page.evaluate(() => window.scrollTo(0, 0));
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await page.screenshot({ path: testInfo.outputPath('planning-published.png'), fullPage: true });
    await page.context().clearCookies();
    await login(page, 'collaborateur@tempo.local');
    await expect(page.getByRole('region', { name: 'Mon planning et mon pointage' }).getByText(name, { exact: false }).first()).toBeVisible();
    await page.goto(`/planning-equipe?equipe=${teamId}&debut=${date}&fin=${date}`);
    await expect(page.getByRole('button', { name: 'Générer un brouillon' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Planning publié', exact: true }).getByText('Léa Robin').first()).toBeVisible();
    await page.goto(`/calendrier?equipe=${teamId}&vue=semaine&ancre=${date}&mois=${date.slice(0,7)}`);
    await expect(page.getByRole('link', { name: 'Horaires & postes' })).toBeVisible();
    await noOverflow(page);
  } finally {
    await client.query('DELETE FROM "Notification" WHERE "actionUrl" LIKE $1', [`%${teamId}%`]);
    await client.query('DELETE FROM "TeamShift" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamPlanningDraft" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamPlanningConfig" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "Team" WHERE id=$1', [teamId]);
  }
});

test('activation du pointage par équipe, entrée sortie puis validation responsable @release @mobile', async ({ page }, testInfo) => {
  const teamId = `release-clock-${randomUUID()}`;
  const name = `Équipe pointage ${testInfo.project.name}`;
  const people = (await client.query<{ id: string; organizationId: string; email: string }>(
    'SELECT id, "organizationId", email FROM "User" WHERE email = ANY($1)', [['manager@tempo.local', 'collaborateur@tempo.local']],
  )).rows;
  const manager = people.find((user) => user.email === 'manager@tempo.local')!;
  const person = people.find((user) => user.email === 'collaborateur@tempo.local')!;
  try {
    await client.query('INSERT INTO "Team" (id,"organizationId",name,"managerId") VALUES ($1,$2,$3,$4)', [teamId, manager.organizationId, name, manager.id]);
    await client.query('INSERT INTO "TeamMembership" (id,"teamId","userId") VALUES ($1,$2,$3)', [randomUUID(), teamId, person.id]);
    await login(page, manager.email);
    await page.goto(`/admin/badgeuses?teamId=${teamId}`);
    await expect(page.getByRole('heading', { name: `Règles de pointage · ${name}`, exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: /Déclarer un appareil|Appareils gérés|Associer un badge|Badges actifs/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /appareil|jeton|badge/i })).toHaveCount(0);
    await expect(page.getByLabel('Jeton appareil à copier', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: 'Autoriser les appareils configurés', exact: true })).toHaveCount(0);
    await page.getByLabel('Activer le pointage pour l’équipe').check();
    await page.getByLabel('Autoriser le pointage personnel sur le web').check();
    await page.getByRole('button', { name: 'Enregistrer une nouvelle révision' }).click();
    await expect(page.getByText(/Dernière révision : 1/)).toBeVisible();
    await noOverflow(page);
    await page.context().clearCookies();
    await login(page, person.email);
    await page.goto(`/pointage?teamId=${teamId}`);
    await page.getByRole('button', { name: 'Entrée', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Sortie', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Sortie', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Entrée', exact: true })).toBeVisible();
    const punches = (await client.query<{ kind: string }>('SELECT kind FROM "AttendancePunch" WHERE "teamId"=$1 ORDER BY "occurredAt"', [teamId])).rows;
    expect(punches.map((punch) => punch.kind)).toEqual(['IN', 'OUT']);
    await noOverflow(page);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await page.evaluate(() => window.scrollTo(0, 0));
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await page.screenshot({ path: testInfo.outputPath('web-attendance.png'), fullPage: true });
    await page.context().clearCookies();
    await login(page, manager.email);
    await page.goto(`/pointage?teamId=${teamId}&userId=${person.id}`);
    await page.getByRole('button', { name: 'Valider cette journée' }).click();
    await expect(page.getByText('Journée validée par un responsable.', { exact: true })).toBeVisible();
    const approval = (await client.query<{ approvedById: string }>('SELECT "approvedById" FROM "AttendanceDayApproval" WHERE "teamId"=$1', [teamId])).rows;
    expect(approval).toEqual([{ approvedById: manager.id }]);
    await noOverflow(page);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await page.evaluate(() => window.scrollTo(0, 0));
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await page.screenshot({ path: testInfo.outputPath('attendance-approved.png'), fullPage: true });
    await page.context().clearCookies();
    await login(page, person.email);
    await page.goto(`/pointage?teamId=${teamId}`);
    await page.getByText('Proposer une correction justifiée', { exact: true }).click();
    await page.getByRole('button', { name: 'Retirer événement 2', exact: true }).click();
    await page.getByRole('button', { name: 'Retirer événement 1', exact: true }).click();
    await page.getByLabel('Justification', { exact: true }).fill('Pointages de test saisis par erreur : aucun travail réalisé.');
    await page.getByRole('button', { name: 'Transmettre au responsable', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Correction en attente', exact: true })).toBeVisible();
    await page.context().clearCookies();
    await login(page, manager.email);
    await page.goto(`/pointage?teamId=${teamId}&userId=${person.id}`);
    await page.getByRole('button', { name: 'Approuver la correction', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Correction approuvée', exact: true })).toBeVisible();
    await expect(page.getByText(/Validation dépassée/)).toBeVisible();
    await page.getByRole('button', { name: 'Valider cette journée' }).click();
    await expect(page.getByText('Journée validée par un responsable.', { exact: true })).toBeVisible();
    expect((await client.query<{ count: number }>('SELECT COUNT(*)::int AS count FROM "AttendancePunch" WHERE "teamId"=$1', [teamId])).rows[0].count).toBe(2);
    expect((await client.query<{ approvedMilliseconds: string }>('SELECT "approvedMilliseconds" FROM "AttendanceDayApproval" WHERE "teamId"=$1', [teamId])).rows[0].approvedMilliseconds).toBe('0');
  } finally {
    await client.query('DELETE FROM "AttendanceDayApproval" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "AttendanceCorrection" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "AttendancePunch" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamAttendancePolicy" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "Team" WHERE id=$1', [teamId]);
  }
});
