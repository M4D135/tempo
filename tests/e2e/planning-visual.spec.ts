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
async function setDark(page: Page, dark: boolean) {
  const current = await page.locator('html').evaluate((element) => element.classList.contains('dark'));
  if (current !== dark) await page.getByRole('button', { name: dark ? 'Passer en mode sombre' : 'Passer en mode clair', exact: true }).click();
}
async function noOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
}

test('brouillon visuel, remplacement, couverture horaire et reprise du publié @release @mobile', async ({ page, isMobile }, testInfo) => {
  test.setTimeout(90_000);
  const teamId = `release-visual-${randomUUID()}`;
  const users = (await client.query<{ id: string; organizationId: string; email: string }>('SELECT id,"organizationId",email FROM "User" WHERE email=ANY($1)', [['manager@tempo.local', 'collaborateur@tempo.local', 'hugo.vincent@tempo.local']])).rows;
  const manager = users.find((user) => user.email === 'manager@tempo.local')!;
  const lea = users.find((user) => user.email === 'collaborateur@tempo.local')!;
  const hugo = users.find((user) => user.email === 'hugo.vincent@tempo.local')!;
  const people = [lea.id, hugo.id];
  const absences = (await client.query<{ startDate: string; endDate: string }>('SELECT "startDate","endDate" FROM "LeaveRequest" WHERE "userId"=ANY($1) AND status IN (\'APPROVED\',\'PENDING\',\'CHANGES_REQUESTED\',\'CANCELLATION_PENDING\',\'SHORTEN_PENDING\')', [people])).rows;
  const neighbours = (await client.query<{ date: string }>('SELECT date FROM "TeamShift" WHERE "userId"=ANY($1) AND active', [people])).rows;
  let date = addDays(todayISO(), 60);
  for (let i = 0; i < 365; i++, date = addDays(date, 1)) {
    if (!absences.some((absence) => absence.startDate <= date && absence.endDate >= date)
      && !neighbours.some((shift) => shift.date >= addDays(date, -8) && shift.date <= addDays(date, 8))) break;
  }
  const settings = { ...defaultTeamPlanningSettings(date), mode: 'CYCLE' as const, respectHolidays: false,
    slots: [{ code: 'M', label: 'Matin', startMinute: 540, endMinute: 720, endDayOffset: 0 as const, breakMinutes: 0 }],
    cycle: { anchorDate: date, days: ['M', null] },
    positions: [{ code: 'GENERAL', label: 'Atelier', skillIds: [], minimumBySlot: { M: 1 } }],
    coverageWeekdays: [1, 2, 3, 4, 5, 6, 7], coverageMode: 'BLOCK' as const };
  const activeRows = async () => (await client.query<{ id: string; draftId: string; userId: string; version: number; startMinute: number; endMinute: number; breakMinutes: number }>('SELECT id,"draftId","userId",version,"startMinute","endMinute","breakMinutes" FROM "TeamShift" WHERE "teamId"=$1 AND active ORDER BY id', [teamId])).rows;
  try {
    // Fixture strictement locale : aucune modification des personnes ou cycles existants.
    await client.query('INSERT INTO "Team" (id,"organizationId",name,"managerId") VALUES ($1,$2,$3,$4)', [teamId, manager.organizationId, `Planning visuel ${testInfo.project.name}`, manager.id]);
    for (const userId of people) await client.query('INSERT INTO "TeamMembership" (id,"teamId","userId") VALUES ($1,$2,$3)', [randomUUID(), teamId, userId]);
    await client.query('INSERT INTO "TeamPlanningConfig" (id,"organizationId","teamId",version,"effectiveFrom",mode,"timeZone",settings,"createdById","updatedAt") VALUES ($1,$2,$3,1,$4,\'CYCLE\',\'Europe/Paris\',$5::jsonb,$6,NOW())', [randomUUID(), manager.organizationId, teamId, date, JSON.stringify(settings), manager.id]);
    for (const [userId, offset] of [[lea.id, 0], [hugo.id, 1]] as const) await client.query('INSERT INTO "TeamCycleAssignment" (id,"organizationId","teamId","userId","startDate","endDate","offset","positionCode","updatedAt") VALUES ($1,$2,$3,$4,$5,$5,$6,\'GENERAL\',NOW())', [randomUUID(), manager.organizationId, teamId, userId, date, offset]);
    const assignmentsBefore = (await client.query('SELECT id,"userId","offset",version FROM "TeamCycleAssignment" WHERE "teamId"=$1 ORDER BY id', [teamId])).rows;
    await login(page, manager.email);
    await page.goto(`/planning-equipe?equipe=${teamId}&debut=${date}&fin=${date}`);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await setDark(page, true);
    await page.getByRole('button', { name: 'Générer un brouillon', exact: true }).click();
    const draft = page.getByRole('region', { name: `Brouillon du ${date}`, exact: true });
    const board = draft.getByRole('region', { name: 'Planning visuel du brouillon', exact: true });
    await expect(board).toBeVisible();
    await expect(board.locator('[data-draft-shift]')).toHaveCount(1);
    const originalId = (await client.query<{ id: string }>('SELECT s.id FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" WHERE s."teamId"=$1 AND d.status=\'DRAFT\'', [teamId])).rows[0].id;
    await board.getByLabel('Rechercher dans le brouillon', { exact: true }).fill('lea');
    await expect(board.getByRole('rowheader', { name: /Hugo Vincent/ })).toHaveCount(0);
    await board.getByLabel('Rechercher dans le brouillon', { exact: true }).fill('');
    await board.getByRole('button', { name: 'Vue compacte', exact: true }).click();
    await expect(board.getByRole('button', { name: 'Vue compacte', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await board.locator(`[data-draft-shift="${originalId}"]`).click();
    const editor = page.getByRole('dialog', { name: 'Modifier un service du brouillon', exact: true });
    await editor.getByRole('button', { name: 'Examiner les remplaçants', exact: true }).click();
    const suggestions = editor.getByRole('region', { name: 'Suggestions de remplaçants', exact: true });
    await expect(suggestions).toContainText('Aucun obstacle détecté');
    await suggestions.getByRole('button', { name: 'Choisir Hugo Vincent', exact: true }).click();
    await expect(editor.getByRole('combobox', { name: 'Collaborateur', exact: true })).toHaveValue(hugo.id);
    await editor.getByLabel('Début du service', { exact: true }).fill('10:00');
    await expect(editor.getByLabel('Début du service', { exact: true })).toBeFocused();
    await noOverflow(page);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await editor.screenshot({ path: testInfo.outputPath('planning-visual-editor.png') });
    await editor.getByRole('button', { name: 'Enregistrer le service', exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect.poll(async () => (await client.query('SELECT "userId","startMinute" FROM "TeamShift" WHERE id=$1', [originalId])).rows[0]).toEqual({ userId: hugo.id, startMinute: 600 });
    await draft.getByRole('button', { name: 'Simuler avant publication', exact: true }).click();
    await expect(draft.getByText(/Publication bloquée/)).toBeVisible();
    await expect(draft.getByText(/Atelier · Matin : 0 disponible pour 1 requis/)).toBeVisible();
    await expect(draft.getByRole('button', { name: 'Publier ce planning', exact: true })).toBeDisabled();
    await expect.poll(async () => (await activeRows()).length).toBe(0);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') {
      await board.screenshot({ path: testInfo.outputPath('planning-visual-draft.png') });
      await page.screenshot({ path: testInfo.outputPath('planning-visual-viewport.png') });
      await setDark(page, false);
      await board.screenshot({ path: testInfo.outputPath('planning-visual-draft-light.png') });
    }
    await board.locator(`[data-draft-shift="${originalId}"]`).click();
    await editor.getByLabel('Début du service', { exact: true }).fill('09:00');
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await editor.screenshot({ path: testInfo.outputPath('planning-visual-editor-light.png') });
    await editor.getByRole('button', { name: 'Enregistrer le service', exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect(draft.getByRole('button', { name: 'Publier ce planning', exact: true })).toHaveCount(0);
    await draft.getByRole('button', { name: 'Simuler avant publication', exact: true }).click();
    await expect(draft.getByText(/Aucun point bloquant/)).toBeVisible();
    await draft.getByRole('button', { name: 'Publier ce planning', exact: true }).click();
    await expect(draft).toHaveCount(0);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await setDark(page, true);
    const publishedBefore = await activeRows();
    expect(publishedBefore).toHaveLength(1);
    expect(publishedBefore[0]).toMatchObject({ id: originalId, userId: hugo.id, startMinute: 540 });

    await page.getByRole('button', { name: 'Reprendre le publié en brouillon', exact: true }).click();
    await expect(board).toBeVisible();
    await expect(draft.getByText(/Repris du planning publié/)).toBeVisible();
    const copiedId = (await client.query<{ id: string }>('SELECT s.id FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" WHERE s."teamId"=$1 AND d.status=\'DRAFT\'', [teamId])).rows[0].id;
    expect(copiedId).not.toBe(originalId);
    if (isMobile) {
      // Même mutation atomique, accessible sans glisser-déposer tactile.
      await board.locator(`[data-draft-shift="${copiedId}"]`).click();
      await editor.getByRole('combobox', { name: 'Collaborateur', exact: true }).selectOption(lea.id);
      await editor.getByRole('button', { name: 'Enregistrer le service', exact: true }).click();
      await expect(editor).toHaveCount(0);
    } else {
      const source = board.locator(`[data-draft-shift="${copiedId}"]`);
      const target = board.locator(`[data-draft-cell="${lea.id}:${date}"]`);
      await source.dragTo(target);
    }
    await expect.poll(async () => (await client.query('SELECT "userId",version FROM "TeamShift" WHERE id=$1', [copiedId])).rows[0]).toEqual({ userId: lea.id, version: 2 });
    expect(await activeRows()).toEqual(publishedBefore);
    const published = page.getByRole('region', { name: 'Planning publié', exact: true });
    await expect(published.getByText('Hugo Vincent', { exact: true })).toBeVisible();
    await expect(published.getByText('Léa Robin', { exact: true })).toHaveCount(0);
    await expect.poll(async () => (await client.query('SELECT COUNT(*)::int AS count FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" WHERE s."teamId"=$1 AND d.status=\'DRAFT\'', [teamId])).rows[0].count).toBe(1);
    await draft.getByRole('button', { name: 'Simuler avant publication', exact: true }).click();
    await expect(draft.getByText(/Aucun point bloquant/)).toBeVisible();
    await draft.getByRole('button', { name: 'Publier ce planning', exact: true }).click();
    await expect(draft).toHaveCount(0);
    await expect(published.getByText('Léa Robin', { exact: true })).toBeVisible();
    expect(await activeRows()).toEqual([expect.objectContaining({ id: copiedId, userId: lea.id, startMinute: 540, endMinute: 720 })]);
    expect((await client.query('SELECT settings FROM "TeamPlanningConfig" WHERE "teamId"=$1', [teamId])).rows[0].settings).toEqual(settings);
    expect((await client.query('SELECT id,"userId","offset",version FROM "TeamCycleAssignment" WHERE "teamId"=$1 ORDER BY id', [teamId])).rows).toEqual(assignmentsBefore);
    await noOverflow(page);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await published.screenshot({ path: testInfo.outputPath('planning-visual-published.png') });
  } finally {
    const drafts = (await client.query<{ id: string }>('SELECT id FROM "TeamPlanningDraft" WHERE "teamId"=$1', [teamId])).rows.map((draft) => draft.id);
    await client.query('DELETE FROM "Notification" WHERE "actionUrl" LIKE $1', [`%${teamId}%`]);
    await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1 AND ("subjectId"=ANY($2) OR data->>\'teamId\'=$3)', [manager.organizationId, [teamId, ...drafts], teamId]);
    await client.query('DELETE FROM "TeamShift" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamPlanningDraft" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamCycleAssignment" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "TeamPlanningConfig" WHERE "teamId"=$1', [teamId]);
    await client.query('DELETE FROM "Team" WHERE id=$1', [teamId]);
  }
});
