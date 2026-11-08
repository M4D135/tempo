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
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await page.waitForURL('**/accueil');
}

async function userId(email: string): Promise<string> {
  return (await client.query<{ id: string }>('SELECT id FROM "User" WHERE email = $1', [email])).rows[0]!.id;
}

/** Premier jour ouvré, non férié, sans aucune demande active de la personne. */
async function freeWorkingDay(personId: string, fromOffset: number): Promise<string> {
  const holidays = new Set((await client.query<{ date: string }>(
    `SELECT h.date FROM "Holiday" h
     JOIN "HolidayCalendar" c ON c.id = h."holidayCalendarId"
     JOIN "Organization" o ON o.id = c."organizationId" WHERE o.slug = 'novatech'`,
  )).rows.map((row) => row.date));
  for (let offset = fromOffset; offset < fromOffset + 200; offset++) {
    const date = addDays(todayISO(), offset);
    if (isoWeekday(date) > 5 || holidays.has(date)) continue;
    const busy = await client.query(
      `SELECT 1 FROM "LeaveRequest" WHERE "userId" = $1 AND status IN ('PENDING','APPROVED','CANCELLATION_PENDING','SHORTEN_PENDING')
       AND "startDate" <= $2 AND "endDate" >= $2 LIMIT 1`,
      [personId, date],
    );
    if (busy.rowCount === 0) return date;
  }
  throw new Error('Aucun jour libre trouvé pour la saisie.');
}

test('Absence d’équipe : « Vérifier » puis « Confirmer » enregistre réellement le congé @mobile', async ({ page }) => {
  const hugo = await userId('hugo.vincent@tempo.local');
  const day = await freeWorkingDay(hugo, 40);
  await login(page, 'manager@tempo.local');
  await page.goto('/equipe/absences');

  const person = page.getByLabel('Personne', { exact: true });
  const type = page.getByLabel('Type de congé ou d’absence', { exact: true });
  await person.selectOption(hugo);
  // Le libellé de l'option porte le suffixe « — décompté du solde » : sélection par valeur.
  await type.selectOption((await type.locator('option', { hasText: 'Congés payés' }).first().getAttribute('value')) ?? '');
  await page.getByLabel('Du', { exact: true }).fill(day);
  await page.getByLabel('Au', { exact: true }).fill(day);
  await page.getByLabel('Créneau', { exact: true }).selectOption('MORNING');

  await page.getByRole('button', { name: 'Vérifier avant d’enregistrer' }).click();
  const preview = page.getByRole('region', { name: 'Aperçu avant enregistrement' });
  await expect(preview).toContainText('0,5');
  // Défaut critique R4 : la saisie doit survivre à l'aperçu.
  await expect(person).toHaveValue(hugo);
  await expect(type).not.toHaveValue('');
  await expect(page.getByLabel('Créneau', { exact: true })).toHaveValue('MORNING');

  await page.getByRole('button', { name: 'Confirmer l’enregistrement' }).click();
  await expect(page.getByText('Planning mis à jour')).toBeVisible();

  const recorded = await client.query<{ id: string; status: string; chargedQuantity: string }>(
    `SELECT id, status, "chargedQuantity" FROM "LeaveRequest" WHERE "userId" = $1 AND "startDate" = $2 AND status = 'APPROVED'`,
    [hugo, day],
  );
  expect(recorded.rowCount).toBe(1);
  expect(Number(recorded.rows[0]!.chargedQuantity)).toBe(0.5);
  const ledger = await client.query<{ type: string; quantity: string }>(
    'SELECT type, quantity FROM "LeaveBalanceTransaction" WHERE "requestId" = $1',
    [recorded.rows[0]!.id],
  );
  expect(ledger.rows.map((row) => [row.type, Number(row.quantity)])).toEqual([['CONSUMPTION', -0.5]]);
});
