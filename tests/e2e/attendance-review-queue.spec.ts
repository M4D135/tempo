import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { addDays, todayISO } from '../../src/lib/dates';
import { civilTimeToInstant } from '../../src/lib/shift-time';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
test.afterAll(async () => { await client?.end(); });

async function login(page: Page) {
  page.setDefaultTimeout(15_000);
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill('manager@tempo.local');
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
}

test('pointages à examiner, filtres et journée détaillée, nuit active préservée @release @mobile', async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const now = new Date();
  // Une équipe de test où il est actuellement 02 h, quel que soit le moment
  // du lancement : le vrai serveur doit reconnaître la nuit publiée 22–06.
  let offset = 2 - now.getUTCHours();
  if (offset < -12) offset += 24;
  const timeZone = offset === 0 ? 'UTC' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
  const today = todayISO(timeZone, now);
  const workDate = addDays(today, -1);
  const teamId = `release-review-${randomUUID()}`;
  const policyId = randomUUID();
  const draftId = randomUUID();
  const manager = (await client.query<{ id: string; organizationId: string }>('SELECT id,"organizationId" FROM "User" WHERE email=$1', ['manager@tempo.local'])).rows[0];
  const people = [
    { id: randomUUID(), firstName: 'Alice', lastName: 'Sortie' },
    { id: randomUUID(), firstName: 'Benoît', lastName: 'Présence' },
    { id: randomUUID(), firstName: 'Clara', lastName: 'Écart' },
    { id: randomUUID(), firstName: 'Diane', lastName: 'Correction' },
    { id: randomUUID(), firstName: 'Émile', lastName: 'Nuit' },
  ];
  const at = (minute: number) => civilTimeToInstant(workDate, minute, timeZone);
  const punch = async (userId: string, kind: string, minute: number) => {
    const id = randomUUID();
    await client.query('INSERT INTO "AttendancePunch" (id,"organizationId","teamId","userId",kind,"occurredAt","recordedAt","workDate","timeZone",source,"sourceKey","payloadHash","policyId") VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,\'WEB\',$1,$1,$9)',
      [id, manager.organizationId, teamId, userId, kind, at(minute), workDate, timeZone, policyId]);
  };
  try {
    await client.query('INSERT INTO "Team" (id,"organizationId",name,"managerId") VALUES ($1,$2,$3,$4)', [teamId, manager.organizationId, `Suivi pointages ${testInfo.project.name}`, manager.id]);
    for (const person of people) {
      await client.query('INSERT INTO "User" (id,"organizationId",email,"firstName","lastName","primaryTeamId","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,NOW())',
        [person.id, manager.organizationId, `${person.id}@attendance-review.example.invalid`, person.firstName, person.lastName, teamId]);
    }
    await client.query('INSERT INTO "TeamAttendancePolicy" (id,"organizationId","teamId","effectiveFrom","timeZone","attendanceEnabled","webClockEnabled","attendanceToleranceMinutes","createdById") VALUES ($1,$2,$3,$4,$5,true,true,10,$6)',
      [policyId, manager.organizationId, teamId, addDays(workDate, -1), timeZone, manager.id]);
    await client.query('INSERT INTO "TeamPlanningDraft" (id,"organizationId","teamId","startDate","endDate","configVersion","settingsSnapshot",status,"createdById","publishedById","publishedAt","updatedAt") VALUES ($1,$2,$3,$4,$4,1,\'{}\'::jsonb,\'PUBLISHED\',$5,$5,NOW(),NOW())',
      [draftId, manager.organizationId, teamId, workDate, manager.id]);
    for (const person of people) {
      const night = person === people[4];
      const startMinute = night ? 22 * 60 : 8 * 60;
      const endMinute = night ? 6 * 60 : 16 * 60;
      const endDayOffset = night ? 1 : 0;
      await client.query('INSERT INTO "TeamShift" (id,"organizationId","teamId","draftId","userId",date,"slotCode","positionCode","startMinute","endMinute","endDayOffset","timeZone","startsAt","endsAt",active,"updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,\'ATELIER\',$8,$9,$10,$11,$12,$13,true,NOW())',
        [randomUUID(), manager.organizationId, teamId, draftId, person.id, workDate, night ? 'N' : 'J', startMinute, endMinute, endDayOffset, timeZone, at(startMinute), at(endMinute + endDayOffset * 1440)]);
    }
    await punch(people[0].id, 'IN', 8 * 60);
    await punch(people[2].id, 'IN', 8 * 60);
    await punch(people[2].id, 'OUT', 14 * 60);
    await punch(people[4].id, 'IN', 22 * 60);
    await client.query('INSERT INTO "AttendanceCorrection" (id,"organizationId","teamId","userId","workDate","timeZone","proposedPunches",reason,"requestedById","sourceFingerprint") VALUES ($1,$2,$3,$4,$5,$6,\'[]\'::jsonb,$7,$4,$1)',
      [randomUUID(), manager.organizationId, teamId, people[3].id, workDate, timeZone, 'Justification privée du jeu de test']);
    expect(at(22 * 60).getTime()).toBeLessThan(now.getTime());
    expect(at(30 * 60).getTime()).toBeGreaterThan(now.getTime());

    await login(page);
    await page.goto(`/equipe-maintenant?${new URLSearchParams({ teamId, reviewFrom: workDate, reviewTo: workDate })}#pointages-a-examiner`);
    const queue = page.getByRole('region', { name: 'Pointages à examiner', exact: true });
    await expect(queue.getByRole('listitem')).toHaveCount(4);
    for (const person of people.slice(0, 4)) await expect(queue.getByRole('heading', { name: `${person.firstName} ${person.lastName}`, exact: true })).toBeVisible();
    await expect(queue.getByText('Émile Nuit', { exact: true })).toHaveCount(0);
    await expect(queue.getByText('Justification privée du jeu de test', { exact: true })).toHaveCount(0);
    await expect(queue.getByText(/ce constat ne prouve pas une absence/)).toBeVisible();
    const clara = queue.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Clara Écart', exact: true }) });
    await expect(clara.getByText('Tolérance : 10 min.', { exact: false })).toBeVisible();
    // Constat R2 : six heures d'affilée sans pause, repère d'aide ajouté au motif existant.
    await expect(clara.getByRole('group', { name: 'Repères de durée du travail', exact: true })).toContainText('6 h de travail sans pause de 20 min · séquence de 6 h 00');
    await expect(queue.getByText(/conformit/i)).toHaveCount(0);
    const downloadPromise = page.waitForEvent('download');
    await queue.getByRole('button', { name: 'Exporter le décompte de la période (.csv)', exact: true }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(`tempo-pointage-${workDate}-${workDate}.csv`);
    const csv = await readFile(await download.path(), 'utf8');
    expect(csv).toContain('Email;Personne;Date;Minutes pointées;Minutes de pause;Minutes prévues;État de la journée;Correction appliquée;Validation;Repères');
    expect(csv).toContain(`Clara Écart;${workDate};360;0;480;Complète;Non;Non validée;6 h de travail sans pause de 20 min`);
    expect(csv).not.toContain('Justification privée du jeu de test');
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') {
      const initiallyDark = await page.locator('html').evaluate((element) => element.classList.contains('dark'));
      for (const dark of [true, false]) {
        const currentlyDark = await page.locator('html').evaluate((element) => element.classList.contains('dark'));
        if (currentlyDark !== dark) await page.getByRole('button', { name: dark ? 'Passer en mode sombre' : 'Passer en mode clair', exact: true }).click();
        await expect.poll(() => page.locator('html').evaluate((element) => element.classList.contains('dark'))).toBe(dark);
        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const theme = dark ? 'dark' : 'light';
        await queue.screenshot({ path: testInfo.outputPath(`attendance-review-queue-${theme}.png`) });
        await queue.getByRole('heading', { name: 'Pointages à examiner', exact: true }).scrollIntoViewIfNeeded();
        await page.screenshot({ path: testInfo.outputPath(`attendance-review-viewport-${theme}.png`) });
      }
      if (initiallyDark) await page.getByRole('button', { name: 'Passer en mode sombre', exact: true }).click();
    }

    await queue.getByRole('combobox', { name: 'Motif de vérification', exact: true }).selectOption('NO_PUNCH');
    await queue.getByRole('button', { name: 'Examiner la période', exact: true }).click();
    await expect(queue.getByRole('listitem')).toHaveCount(1);
    await expect(queue.getByRole('heading', { name: 'Benoît Présence', exact: true })).toBeVisible();
    await expect(queue.getByRole('combobox', { name: 'Motif de vérification', exact: true })).toHaveValue('NO_PUNCH');

    await queue.getByRole('combobox', { name: 'Motif de vérification', exact: true }).selectOption('ALL');
    await queue.getByLabel('Nom dans la file', { exact: true }).fill('clara');
    await queue.getByRole('button', { name: 'Examiner la période', exact: true }).click();
    await expect(queue.getByRole('listitem')).toHaveCount(1);
    await expect(queue.getByRole('heading', { name: 'Clara Écart', exact: true })).toBeVisible();
    await expect(queue.getByRole('combobox', { name: 'Motif de vérification', exact: true }).locator('option[value="DURATION_VARIANCE"]')).toHaveText('Écart de durée (1)');
    await expect(queue.getByRole('combobox', { name: 'Motif de vérification', exact: true }).locator('option[value="NO_PUNCH"]')).toHaveText('Prévu sans pointage (0)');
    const dayLink = queue.getByRole('link', { name: 'Examiner la journée', exact: true });
    await expect(dayLink).toHaveAttribute('href', `/pointage?${new URLSearchParams({ teamId, userId: people[2].id, date: workDate })}`);
    await dayLink.click();
    const day = page.getByRole('region', { name: 'Journée consultée', exact: true });
    await expect(day).toContainText('Clara Écart');
    await expect(day.getByRole('heading', { name: 'Chronologie', exact: true })).toBeVisible();
    await expect(day.getByText('Durée prévue', { exact: true })).toBeVisible();
    expect((await client.query('SELECT id FROM "AttendancePunch" WHERE "teamId"=$1', [teamId])).rowCount).toBe(4);
    expect((await client.query('SELECT id FROM "AttendanceDayApproval" WHERE "teamId"=$1', [teamId])).rowCount).toBe(0);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  } finally {
    await client.query('DELETE FROM "AuditEvent" WHERE action=\'export.attendance\' AND data->>\'teamId\'=$1', [teamId]);
    await client.query('DELETE FROM "AttendanceCorrection" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "AttendancePunch" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamAttendancePolicy" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamShift" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamPlanningDraft" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "User" WHERE id=ANY($1)', [people.map((person) => person.id)]);
    await client.query('DELETE FROM "Team" WHERE id=$1', [teamId]);
  }
});
