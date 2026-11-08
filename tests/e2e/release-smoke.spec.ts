import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { addDays, formatMediumFr, isoWeekday, todayISO } from '../../src/lib/dates';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

// Le même parcours tourne sur le standalone exact avant promotion. La base est
// explicitement jetable et seedée par le webServer Playwright, jamais la prod.
let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
test.afterAll(async () => { await client?.end(); });

async function login(page: Page, email = 'collaborateur@tempo.local') {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
}

async function workingDay(offset: number, consecutiveDays = 1) {
  const holidays = new Set((await client.query<{ date: string }>(
    `SELECT h.date FROM "Holiday" h
     JOIN "HolidayCalendar" c ON c.id = h."holidayCalendarId"
     JOIN "Organization" o ON o.id = c."organizationId" WHERE o.slug = 'novatech'`,
  )).rows.map((row) => row.date));
  const start = addDays(todayISO(), offset);
  for (let shift = 0; shift < 14; shift++) {
    const candidate = addDays(start, shift);
    const dates = Array.from({ length: consecutiveDays }, (_, index) => addDays(candidate, index));
    if (dates.every((date) => isoWeekday(date) <= 5 && !holidays.has(date))) return candidate;
  }
  throw new Error('Le seed ne contient pas de période travaillée utilisable.');
}

async function expectNoPageOverflow(page: Page) {
  await expect.poll(() => page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )).toBeLessThanOrEqual(1);
}

async function savedRequestId(page: Page) {
  const href = await page.getByRole('link', { name: 'Voir la demande', exact: true }).getAttribute('href');
  expect(href).toMatch(/^\/demandes\/[^/]+$/);
  return href!.slice('/demandes/'.length);
}

async function requestState(id: string) {
  const result = await client.query<{
    status: string; startDate: string; endDate: string; submittedAt: Date | null;
    backupUserId: string | null; publicComment: string | null; version: number;
    chargedQuantity: number; approvals: number; ledgerEntries: number; emails: number;
  }>(
    `SELECT r.status, r."startDate", r."endDate", r."submittedAt", r."backupUserId", r."publicComment", r.version,
       r."chargedQuantity"::float8 AS "chargedQuantity",
       (SELECT COUNT(*)::int FROM "ApprovalStep" s WHERE s."leaveRequestId" = r.id) AS approvals,
       (SELECT COUNT(*)::int FROM "LeaveBalanceTransaction" t WHERE t."requestId" = r.id) AS "ledgerEntries",
       (SELECT COUNT(*)::int FROM "EmailOutbox" e WHERE e."requestId" = r.id) AS emails
     FROM "LeaveRequest" r WHERE r.id = $1`, [id],
  );
  expect(result.rows).toHaveLength(1);
  return result.rows[0];
}

async function cleanupRequest(id: string | undefined) {
  if (!id) return;
  await client.query('DELETE FROM "EmailOutbox" WHERE "requestId" = $1', [id]);
  await client.query('DELETE FROM "Notification" WHERE "actionUrl" IN ($1, $2)', [`/demandes/${id}`, `/validations/${id}`]);
  // Ces fixtures utilisent CSS, sans aucun mouvement de solde.
  await client.query('DELETE FROM "LeaveRequest" WHERE id = $1', [id]);
}

test('connexion et calendrier utilisable sans débordement @release @mobile', async ({ page }) => {
  const today = todayISO();
  await login(page);
  await expect(page.getByRole('heading', { name: /Bonjour, Léa/ })).toBeVisible();
  await page.goto(`/calendrier?mois=${today.slice(0, 7)}&vue=semaine&ancre=${today}&equipe=toutes`);
  await expect(page.getByRole('heading', { name: 'Calendrier', exact: true })).toBeVisible();
  await expect(page.locator('#calendrier-surface').getByText('Léa Robin', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Semaine suivante', exact: true })).toBeVisible();
  await expectNoPageOverflow(page);
  await page.getByRole('link', { name: 'Semaine suivante', exact: true }).click();
  // La navigation ancre au jeudi de la semaine suivante (mois majoritaire).
  await expect(page).toHaveURL(new RegExp(`ancre=${addDays(today, 11 - isoWeekday(today))}`));
  await expect(page.getByRole('link', { name: 'Semaine précédente', exact: true })).toBeVisible();
  await expectNoPageOverflow(page);
});

test('brouillon sauvegardé dès les dates puis réellement repris @release @mobile', async ({ page }, testInfo) => {
  const date = await workingDay(100, 2);
  let requestId: string | undefined;
  try {
    await login(page);
    await page.goto('/poser');
    await page.getByRole('radio', { name: /Congé sans solde/ }).click();
    await page.getByLabel('Premier jour').fill(date);
    await page.getByLabel('Dernier jour').fill(date);
    await expect(page.getByText(/1 jour décompté/)).toBeVisible();
    await page.getByRole('button', { name: 'Enregistrer et reprendre plus tard', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Brouillon enregistré' })).toBeVisible();
    requestId = await savedRequestId(page);
    expect(await requestState(requestId)).toMatchObject({
      status: 'DRAFT', startDate: date, endDate: date, submittedAt: null,
      chargedQuantity: 1, approvals: 0, ledgerEntries: 0, emails: 0,
    });

    // Nouvelle navigation serveur : les champs viennent de la base et non de l’état React.
    await page.goto(`/poser?reprise=${requestId}`);
    await expect(page.getByRole('heading', { name: 'Reprendre la demande' })).toBeVisible();
    await expect(page.getByRole('radio', { name: /Congé sans solde/ })).toBeChecked();
    await page.getByRole('button', { name: 'Continuer', exact: true }).click();
    await expect(page.getByLabel('Premier jour')).toHaveValue(date);
    await expect(page.getByLabel('Dernier jour')).toHaveValue(date);
    await page.getByLabel('Dernier jour').fill(addDays(date, 1));
    await expect(page.getByText(/2 jours décomptés/)).toBeVisible();
    await expectNoPageOverflow(page);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') {
      await page.screenshot({ path: testInfo.outputPath('draft-resumed.png'), fullPage: true });
    }
    await page.getByRole('button', { name: 'Enregistrer et reprendre plus tard', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Brouillon enregistré' })).toBeVisible();
    expect(await savedRequestId(page)).toBe(requestId);
    expect(await requestState(requestId)).toMatchObject({
      status: 'DRAFT', startDate: date, endDate: addDays(date, 1), submittedAt: null,
      chargedQuantity: 2, approvals: 0, ledgerEntries: 0, emails: 0,
    });
  } finally {
    await cleanupRequest(requestId);
  }
});

test('alternatives et relais disponibles, puis pré-validation réelle du manager @release', async ({ page }, testInfo) => {
  const date = await workingDay(140);
  const backup = (await client.query<{ id: string }>('SELECT id FROM "User" WHERE email = $1', ['hugo.vincent@tempo.local'])).rows[0];
  expect(backup).toBeDefined();
  let requestId: string | undefined;
  try {
    await login(page);
    await page.goto('/poser');
    await page.getByRole('radio', { name: /Congé sans solde/ }).click();
    await page.getByLabel('Premier jour').fill(date);
    await page.getByLabel('Dernier jour').fill(date);
    await expect(page.getByText(/1 jour décompté/)).toBeVisible();
    await page.getByRole('button', { name: 'Continuer', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Impact sur l’équipe' })).toBeVisible();
    await page.getByRole('button', { name: 'Chercher d’autres dates', exact: true }).click();
    await expect(page.getByText(/1 jour décomptés? · aucune alerte de couverture/).first()).toBeVisible({ timeout: 15_000 });
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') {
      await page.screenshot({ path: testInfo.outputPath('date-alternatives.png'), fullPage: true });
    }
    await page.getByRole('button', { name: 'Choisir ces dates', exact: true }).first().click();
    const chosenDate = await page.getByLabel('Premier jour').inputValue();
    expect(chosenDate).not.toBe(date);
    await expect(page.getByLabel('Dernier jour')).toHaveValue(chosenDate);
    await expect(page.getByText(/1 jour décompté/)).toBeVisible();
    await page.getByRole('button', { name: 'Continuer', exact: true }).click();
    await page.getByRole('button', { name: 'Continuer', exact: true }).click();
    await expect(page.getByRole('option', { name: 'Hugo Vincent — disponible sur toute la période', exact: true })).toBeAttached();
    await page.getByLabel('Personne de relais').selectOption(backup.id);
    await expect(page.getByText('Ce relais est disponible sur les demi-journées de votre absence.', { exact: true })).toBeVisible();
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') {
      await page.screenshot({ path: testInfo.outputPath('relay-availability.png'), fullPage: true });
    }
    await page.getByLabel('Commentaire pour le responsable').fill('Parcours synthétique de validation de version.');
    await page.getByRole('button', { name: 'Continuer', exact: true }).click();
    await expect(page.getByText('Hugo Vincent', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Envoyer en pré-validation', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'OK Léa, c’est noté.' })).toBeVisible();
    requestId = await savedRequestId(page);
    expect(await requestState(requestId)).toMatchObject({
      status: 'PENDING', startDate: chosenDate, endDate: chosenDate,
      backupUserId: backup.id, chargedQuantity: 1, approvals: 1, ledgerEntries: 0,
    });

    await page.context().clearCookies();
    await login(page, 'manager@tempo.local');
    await page.goto(`/validations/${requestId}`);
    await expect(page.getByText('Parcours synthétique de validation de version.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Pré-valider', exact: true }).click();
    await page.waitForURL('**/validations');
    expect(await requestState(requestId)).toMatchObject({ status: 'APPROVED', approvals: 1, ledgerEntries: 0 });
    const decisions = await client.query<{ status: string; email: string }>(
      `SELECT s.status, u.email FROM "ApprovalStep" s JOIN "User" u ON u.id = s."actedById" WHERE s."leaveRequestId" = $1`, [requestId],
    );
    expect(decisions.rows).toEqual([{ status: 'APPROVED', email: 'manager@tempo.local' }]);
    await page.goto(`/demandes/${requestId}`);
    await expect(page.getByText('Pré-validée', { exact: true }).first()).toBeVisible();
  } finally {
    await cleanupRequest(requestId);
  }
});

test('pilotage signale un déficit futur et ouvre le créneau correspondant @release', async ({ page }) => {
  const date = await workingDay(1);
  const requestId = `release-risk-${randomUUID()}`;
  const fixture = (await client.query<{ organizationId: string; userId: string; leaveTypeId: string; teamId: string }>(
    `SELECT u."organizationId", u.id AS "userId", t.id AS "leaveTypeId", u."primaryTeamId" AS "teamId"
     FROM "User" u JOIN "LeaveType" t ON t."organizationId" = u."organizationId" AND t.code = 'CSS'
     WHERE u.email = 'antoine.leroy@tempo.local'`,
  )).rows[0];
  expect(fixture).toBeDefined();
  expect(date > todayISO() && date <= addDays(todayISO(), 13)).toBe(true);
  try {
    // Fixture de lecture bornée à l’équipe seed Cybersécurité (un membre, seuil 1).
    await client.query(
      `INSERT INTO "LeaveRequest" (id, "organizationId", "userId", "leaveTypeId", "startDate", "endDate", "chargedQuantity", status, version, "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $5, 1, 'APPROVED', 2, NOW())`,
      [requestId, fixture.organizationId, fixture.userId, fixture.leaveTypeId, date],
    );
    await login(page, 'manager@tempo.local');
    await page.goto('/pilotage?vue=presences');
    await expect(page.getByRole('heading', { name: 'Demi-journées sous tension · 14 jours' })).toBeVisible();
    const slotLink = page.getByRole('link', { name: `Voir Cybersécurité dans le calendrier le ${formatMediumFr(date)} matin`, exact: true });
    await expect(slotLink).toBeVisible();
    const slot = page.getByRole('listitem').filter({ has: slotLink });
    await expect(slot).toContainText('Déficit confirmé');
    await expect(slot).toContainText('0 disponible sur 1 · minimum 1');
    await expect(slotLink).toHaveAttribute('href', `/calendrier?mois=${date.slice(0, 7)}&affichage=planning&periode=semaine&ancre=${date}&equipe=${fixture.teamId}`);
    await slotLink.click();
    await expect(page).toHaveURL(new RegExp(`ancre=${date}&equipe=${fixture.teamId}`));
    await expect(page.getByRole('heading', { name: 'Calendrier', exact: true })).toBeVisible();
    await expect(page.locator('#calendrier-surface').getByText('Antoine Leroy', { exact: true })).toBeVisible();
  } finally {
    await cleanupRequest(requestId);
  }
});

test('administration expose le suivi des notifications avec SMTP désactivé @release', async ({ page }) => {
  const counts = await client.query<{ status: string; count: number }>(
    `SELECT e.status, COUNT(*)::int AS count FROM "EmailOutbox" e
     JOIN "Organization" o ON o.id = e."organizationId"
     WHERE o.slug = 'novatech' AND e."createdAt" >= NOW() - INTERVAL '30 days' GROUP BY e.status`,
  );
  const skipped = counts.rows.find((row) => row.status === 'SKIPPED')?.count ?? 0;
  expect(skipped).toBeGreaterThan(0); // Le seed a réellement produit des notifications.
  expect(counts.rows.filter((row) => row.status === 'PENDING' || row.status === 'SENT')).toEqual([]);
  await login(page, 'admin@tempo.local');
  await page.goto('/admin/notifications');
  await expect(page.getByRole('heading', { name: 'Livraison des notifications', exact: true })).toBeVisible();
  await expect(page.getByText(/L’envoi email n’est pas configuré\. Les notifications restent disponibles dans Tempo\./)).toBeVisible();
  await expect(page.getByText('Non envoyés', { exact: true }).locator('..')).toContainText(String(skipped));
  await expect(page.getByRole('heading', { name: 'Derniers événements de livraison' })).toBeVisible();
  await expectNoPageOverflow(page);
});
