import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { addDays, formatMediumFr, isoWeekday, todayISO } from '../../src/lib/dates';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

// Données synthétiques dans la base jetable du projet ; aucune notification créée.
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

test('dernier détenteur absent, compétence à sécuriser et calendrier mobile @release @mobile', async ({ page }, testInfo) => {
  const skillId = `release-skill-${randomUUID()}`;
  const requestId = `release-skill-leave-${randomUUID()}`;
  const skillName = 'Relais technique de démonstration';
  const actor = (await client.query<{
    id: string; organizationId: string; teamId: string; teamName: string;
    workScheduleId: string; managerEmail: string; timezone: string;
  }>(
    `SELECT u.id, u."organizationId", t.id AS "teamId", t.name AS "teamName", u."workScheduleId",
      manager.email AS "managerEmail", manager.timezone
     FROM "User" u JOIN "Team" t ON t.id = u."primaryTeamId" AND t."organizationId" = u."organizationId"
     JOIN "User" manager ON manager.id = t."managerId" AND manager."organizationId" = u."organizationId"
     WHERE u.email = $1 AND manager.email = $2 AND u.status = 'ACTIVE' AND t.active`,
    ['hugo.vincent@tempo.local', 'manager@tempo.local'],
  )).rows[0];
  expect(actor).toBeDefined();
  const leaveType = (await client.query<{ id: string }>(
    'SELECT id FROM "LeaveType" WHERE "organizationId" = $1 AND code = $2', [actor.organizationId, 'CSS'],
  )).rows[0];
  expect(leaveType).toBeDefined();
  const today = todayISO(actor.timezone);
  const windowEnd = addDays(today, 13);
  // Un seul client pg : ces lectures restent séquentielles.
  const schedule = await client.query<{ weekday: number }>(
      'SELECT weekday FROM "WorkScheduleDay" WHERE "workScheduleId" = $1 AND working AND "morningWorking"', [actor.workScheduleId],
    );
  const holidays = await client.query<{ date: string }>(
      `SELECT h.date FROM "User" u JOIN "Site" s ON s.id = u."siteId"
       JOIN "Holiday" h ON h."holidayCalendarId" = s."holidayCalendarId"
       WHERE u.id = $1 AND u."organizationId" = $2 AND s."organizationId" = $2 AND h.date BETWEEN $3 AND $4`,
      [actor.id, actor.organizationId, today, windowEnd],
    );
  const absences = await client.query<{ startDate: string; endDate: string }>(
      `SELECT "startDate", "endDate" FROM "LeaveRequest" WHERE "userId" = $1 AND "organizationId" = $2
       AND status IN ('PENDING', 'APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING')
       AND "startDate" <= $4 AND "endDate" >= $3`, [actor.id, actor.organizationId, today, windowEnd],
    );
  const workedDays = new Set(schedule.rows.map((day) => day.weekday));
  const holidayDates = new Set(holidays.rows.map((holiday) => holiday.date));
  const date = Array.from({ length: 13 }, (_, index) => addDays(today, index + 1)).find((candidate) => (
    workedDays.has(isoWeekday(candidate)) && !holidayDates.has(candidate)
    && !absences.rows.some((absence) => absence.startDate <= candidate && absence.endDate >= candidate)
  ));
  expect(date, 'Le seed doit offrir un matin travaillé libre dans les 14 jours.').toBeDefined();

  try {
    await client.query(
      `INSERT INTO "Skill" (id, "organizationId", name, criticality, "minimumAvailable", mode, active)
       VALUES ($1, $2, $3, 3, 1, 'WARN', true)`, [skillId, actor.organizationId, skillName],
    );
    await client.query('INSERT INTO "UserSkill" ("userId", "skillId") VALUES ($1, $2)', [actor.id, skillId]);
    await client.query(
      `INSERT INTO "LeaveRequest" (id, "organizationId", "userId", "leaveTypeId", "startDate", "endDate", "startPart", "endPart", "chargedQuantity", status, version, "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $5, 'MORNING', 'MORNING', 0.5, 'APPROVED', 1, NOW())`,
      [requestId, actor.organizationId, actor.id, leaveType.id, date],
    );
    await login(page, actor.managerEmail);
    await page.goto('/pilotage?vue=presences');
    const panel = page.getByRole('region', { name: 'Compétences à sécuriser', exact: true });
    const more = panel.locator('details > summary');
    if (await more.count()) await more.click();
    const row = panel.getByRole('listitem').filter({ hasText: skillName }).filter({ hasText: formatMediumFr(date!) });
    await expect(row).toHaveCount(1);
    await expect(row.getByText('Déficit confirmé', { exact: true })).toBeVisible();
    await expect(row).toContainText('0 disponible');
    await expect(row).toContainText('matin');
    const calendarLink = row.getByRole('link', { name: `Voir ${actor.teamName} le ${formatMediumFr(date!)} matin`, exact: true });
    await expect(calendarLink).toBeVisible();
    await expect(calendarLink).toHaveAttribute('href', `/calendrier?${new URLSearchParams({ mois: date!.slice(0, 7), affichage: 'planning', periode: 'semaine', ancre: date!, equipe: actor.teamId })}`);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await panel.screenshot({ path: testInfo.outputPath('skill-coverage.png') });
    await calendarLink.click();
    await expect(page.getByRole('heading', { name: 'Calendrier', exact: true })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`ancre=${date}`));
    await expectNoPageOverflow(page);
  } finally {
    await client.query('DELETE FROM "LeaveRequest" WHERE id = $1 AND "organizationId" = $2', [requestId, actor.organizationId]);
    await client.query('DELETE FROM "UserSkill" WHERE "skillId" = $1 AND "userId" = $2', [skillId, actor.id]);
    await client.query('DELETE FROM "Skill" WHERE id = $1 AND "organizationId" = $2', [skillId, actor.organizationId]);
  }
});

async function expectNoPageOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
}
