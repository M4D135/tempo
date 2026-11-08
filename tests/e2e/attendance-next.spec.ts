import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import pg from 'pg';
import { hashPassword } from '../../src/server/auth-password';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';
let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
test.afterAll(async () => { await client?.end(); });

test('correction réelle préremplie, nuit du changement d’heure et bilan mensuel @release @mobile', async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const unexpectedDialogs: string[] = [];
  page.on('dialog', async (dialog) => { unexpectedDialogs.push(`${dialog.type()}: ${dialog.message()}`); await dialog.dismiss(); });
  const orgId = `release-attendance-next-${randomUUID()}`; const userId = randomUUID(); const teamId = randomUUID(); const policyId = randomUUID(); const draftId = randomUUID();
  const email = `attendance-next-${randomUUID()}@tempo.test`; const workDate = '2020-03-28';
  try {
    await client.query('INSERT INTO "Organization" (id,name,slug,"updatedAt") VALUES ($1,$2,$1,NOW())', [orgId, 'Pointage de vérification']);
    await client.query('INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,"isSuperAdmin","passwordHash","updatedAt") VALUES ($1,$2,$3,\'Camille\',\'Test\',\'ADMIN\',true,$4,NOW())', [userId, orgId, email, await hashPassword(E2E_PASSWORD)]);
    await client.query('INSERT INTO "Team" (id,"organizationId",name,"managerId") VALUES ($1,$2,\'Nuit de vérification\',$3)', [teamId, orgId, userId]);
    await client.query('UPDATE "User" SET "primaryTeamId"=$1 WHERE id=$2', [teamId, userId]);
    await client.query('INSERT INTO "TeamAttendancePolicy" (id,"organizationId","teamId","effectiveFrom","attendanceEnabled","webClockEnabled","createdById") VALUES ($1,$2,$3,\'2019-01-01\',true,true,$4)', [policyId, orgId, teamId, userId]);
    await client.query('INSERT INTO "TeamPlanningDraft" (id,"organizationId","teamId","startDate","endDate","configVersion","settingsSnapshot",status,"createdById","publishedAt","updatedAt") VALUES ($1,$2,$3,$4,$4,1,\'{}\',\'PUBLISHED\',$5,\'2020-03-27T12:00:00Z\',NOW())', [draftId, orgId, teamId, workDate, userId]);
    await client.query('INSERT INTO "TeamShift" (id,"organizationId","teamId","draftId","userId",date,"slotCode","positionCode","startMinute","endMinute","endDayOffset","startsAt","endsAt",active,"updatedAt") VALUES ($1,$2,$3,$4,$5,$6,\'N\',\'TEST\',1320,360,1,\'2020-03-28T21:00:00Z\',\'2020-03-29T04:00:00Z\',true,NOW())', [randomUUID(), orgId, teamId, draftId, userId, workDate]);
    for (const [kind, instant] of [['IN', '2020-03-28T21:00:00Z'], ['OUT', '2020-03-29T04:00:00Z']]) await client.query('INSERT INTO "AttendancePunch" (id,"organizationId","teamId","userId","policyId","workDate","timeZone",kind,"occurredAt","recordedAt",source,"sourceKey","payloadHash") VALUES ($1,$2,$3,$4,$5,$6,\'Europe/Paris\',$7,$8,$8,\'WEB\',$1,\'synthetic\')', [randomUUID(), orgId, teamId, userId, policyId, workDate, kind, instant]);
    await page.goto('/login'); await page.getByLabel('Adresse email').fill(email); await page.getByLabel('Mot de passe').fill(E2E_PASSWORD); await page.getByRole('button', { name: 'Se connecter', exact: true }).click(); await page.waitForURL('**/accueil');
    await page.goto(`/pointage?teamId=${teamId}&date=${workDate}`); await page.getByText('Proposer une correction justifiée', { exact: true }).click();
    const editor = page.locator('#correction');
    await expect(editor.getByLabel('Heure événement 1', { exact: true })).toHaveValue(/^22:00(?::00(?:\.000)?)?$/);
    await expect(editor.getByLabel('Date événement 2', { exact: true })).toHaveValue('2020-03-29');
    await expect(editor.getByLabel('Heure événement 2', { exact: true })).toHaveValue(/^06:00(?::00(?:\.000)?)?$/);
    await editor.getByLabel('Heure événement 2', { exact: true }).fill('07:00:00.000');
    await expect(editor.getByRole('row').filter({ hasText: 'Travail' })).toContainText('+1 h 00');
    await expect(editor.getByRole('row').filter({ hasText: 'Part entre 22 h et 6 h' })).toContainText('+0 h 00');
    await editor.getByLabel('Justification', { exact: true }).fill('Sortie réelle vérifiée, fixture synthétique.');
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await editor.screenshot({ path: testInfo.outputPath('correction-comparison.png') });
    await editor.getByRole('button', { name: 'Transmettre au responsable', exact: true }).click();
    expect(unexpectedDialogs, 'Enregistrer une correction ne doit pas demander d’abandonner la saisie').toEqual([]);
    await expect(page.getByRole('heading', { name: 'Correction en attente', exact: true })).toBeVisible();
    expect((await client.query('SELECT status,"proposedPunches" FROM "AttendanceCorrection" WHERE "organizationId"=$1', [orgId])).rows[0]).toMatchObject({ status: 'PENDING', proposedPunches: { points: [{ kind: 'IN', at: new Date('2020-03-28T21:00:00Z').getTime() }, { kind: 'OUT', at: new Date('2020-03-29T05:00:00Z').getTime() }] } });
    await page.goto(`/pointage/bilan?teamId=${teamId}&date=${workDate}&periode=month`);
    await expect(page.getByRole('heading', { name: 'Bilan du pointage', exact: true })).toBeVisible();
    await expect(page.getByText('Travail enregistré', { exact: true }).locator('..')).toContainText('7 h');
    await expect(page.getByRole('table').getByRole('row').filter({ hasText: 'Camille Test' })).toContainText('7 h');
    await expect(page.getByText(/1 journée\(s\) avec correction en attente/)).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await page.screenshot({ path: testInfo.outputPath('attendance-month.png'), fullPage: true });
    expect((await client.query('SELECT id FROM "AttendancePunch" WHERE "organizationId"=$1', [orgId])).rowCount).toBe(2);
    expect((await client.query('SELECT id FROM "EmailOutbox" WHERE "organizationId"=$1', [orgId])).rowCount).toBe(0);
    expect(unexpectedDialogs, 'La correction enregistrée doit permettre de consulter le bilan sans avertissement de saisie perdue').toEqual([]);
    // Une donnée historique incohérente doit donner une consigne lisible,
    // sans total inventé ni page d'erreur technique, y compris sans équipe explicite.
    await client.query('UPDATE "AttendanceCorrection" SET status=\'APPROVED\',"reviewedAt"=NULL WHERE "organizationId"=$1', [orgId]);
    for (const url of [`/pointage?teamId=${teamId}&date=${workDate}`, `/pointage/bilan?teamId=${teamId}&date=${workDate}`, '/pointage/bilan']) {
      await page.goto(url);
      await expect(page.getByRole('alert').filter({ hasText: /Contactez un administrateur/ })).toContainText(/correction.*date.*Contactez un administrateur/i);
      await expect(page.getByText('Travail enregistré', { exact: true })).toHaveCount(0);
      await expect(page.getByText('Sortie réelle vérifiée, fixture synthétique.', { exact: true })).toHaveCount(0);
    }
    expect((await client.query('SELECT "reviewedAt" FROM "AttendanceCorrection" WHERE "organizationId"=$1', [orgId])).rows[0].reviewedAt).toBeNull();
    expect((await client.query('SELECT id FROM "AttendancePunch" WHERE "organizationId"=$1', [orgId])).rowCount).toBe(2);
  } finally {
    await client.query('DELETE FROM "AttendanceDayApproval" WHERE "organizationId"=$1', [orgId]); await client.query('DELETE FROM "AttendanceCorrection" WHERE "organizationId"=$1', [orgId]); await client.query('DELETE FROM "AttendancePunch" WHERE "organizationId"=$1', [orgId]); await client.query('DELETE FROM "TeamPlanningDraft" WHERE "organizationId"=$1', [orgId]); await client.query('DELETE FROM "TeamAttendancePolicy" WHERE "organizationId"=$1', [orgId]); await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1', [orgId]); await client.query('DELETE FROM "EmailOutbox" WHERE "organizationId"=$1', [orgId]); await client.query('UPDATE "User" SET "primaryTeamId"=NULL WHERE "organizationId"=$1', [orgId]); await client.query('DELETE FROM "Team" WHERE "organizationId"=$1', [orgId]); await client.query('DELETE FROM "User" WHERE "organizationId"=$1', [orgId]); await client.query('DELETE FROM "Organization" WHERE id=$1', [orgId]);
  }
});
