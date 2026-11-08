import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import pg from 'pg';
import { hashPassword } from '../../src/server/auth-password';
import { addDays, isoWeekday, todayISO } from '../../src/lib/dates';
import { defaultTeamPlanningSettings } from '../../src/server/domain/team-planning';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
let fixtureOrganizationId: string | undefined;
test.afterEach(async () => {
  if (!fixtureOrganizationId) return;
  const organizationId = fixtureOrganizationId;
    // Indépendant de l’état du navigateur : une fermeture ou un échec de test
    // conserve le nettoyage de cette seule organisation synthétique.
    await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1', [organizationId]);
    await client.query('DELETE FROM "TeamPlanningDraft" WHERE "organizationId"=$1', [organizationId]);
    await client.query('DELETE FROM "TeamCycleAssignment" WHERE "organizationId"=$1', [organizationId]);
    await client.query('DELETE FROM "TeamPlanningConfig" WHERE "organizationId"=$1', [organizationId]);
    await client.query('UPDATE "User" SET "primaryTeamId"=NULL WHERE "organizationId"=$1', [organizationId]);
    await client.query('DELETE FROM "Team" WHERE "organizationId"=$1', [organizationId]);
    await client.query('DELETE FROM "User" WHERE "organizationId"=$1', [organizationId]);
    await client.query('DELETE FROM "Organization" WHERE id=$1', [organizationId]);
  fixtureOrganizationId = undefined;
});
test.afterAll(async () => { await client?.end(); });

test('cycle nommé, pause et besoin daté puis scénario retrouvé et archivé @release @mobile', async ({ page, isMobile }, testInfo) => {
  test.setTimeout(90_000);
  const unexpectedDialogs: string[] = [];
  page.on('dialog', async (dialog) => { unexpectedDialogs.push(dialog.message()); await dialog.dismiss(); });
  const organizationId = `release-planning-advanced-${randomUUID()}`;
  const userId = randomUUID();
  const teamId = randomUUID();
  const email = `planning-${randomUUID()}@tempo.test`;
  const today = todayISO('Europe/Paris');
  const nextWeek = addDays(today, 7);
  const start = addDays(nextWeek, (8 - isoWeekday(nextWeek)) % 7);
  const name = `Renfort pilote ${testInfo.project.name}`;
  const settings = defaultTeamPlanningSettings(today);
  settings.mode = 'CYCLE';
  settings.cycle = { anchorDate: today, days: ['AM'] };
  settings.respectHolidays = false;
  settings.coverageWeekdays = [1, 2, 3, 4, 5, 6, 7];
  settings.positions[0].minimumBySlot = { AM: 0, PM: 0 };
  fixtureOrganizationId = organizationId;
    await client.query('INSERT INTO "Organization" (id,name,slug,"updatedAt") VALUES ($1,$2,$1,NOW())', [organizationId, 'Entreprise planning synthétique']);
    await client.query('INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,"isSuperAdmin","passwordHash",timezone,"updatedAt") VALUES ($1,$2,$3,\'Camille\',\'Planning\',\'ADMIN\',true,$4,\'Europe/Paris\',NOW())', [userId, organizationId, email, await hashPassword(E2E_PASSWORD)]);
    await client.query('INSERT INTO "Team" (id,"organizationId",name,"managerId") VALUES ($1,$2,\'Atelier planning synthétique\',$3)', [teamId, organizationId, userId]);
    await client.query('UPDATE "User" SET "primaryTeamId"=$1 WHERE id=$2', [teamId, userId]);
    await client.query('INSERT INTO "TeamPlanningConfig" (id,"organizationId","teamId",version,"effectiveFrom",mode,"timeZone",settings,"createdById","updatedAt") VALUES ($1,$2,$3,1,$4,\'CYCLE\',\'Europe/Paris\',$5,$6,NOW())', [randomUUID(), organizationId, teamId, today, JSON.stringify(settings), userId]);
    await page.goto('/login', { timeout: 15_000 });
    await page.getByLabel('Adresse email').fill(email);
    await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
    await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
    await page.waitForURL('**/accueil');
    await page.goto(`/admin/equipes/${teamId}/organisation`);
    await expect(page.getByLabel('Applicable à partir du', { exact: true })).toBeEnabled();
    await page.getByLabel('Applicable à partir du', { exact: true }).fill(start);
    await expect(page.getByLabel('Moyenne maximale sur douze semaines (heures par semaine)', { exact: true })).toHaveValue('44');
    await page.getByLabel('Moyenne maximale sur douze semaines (heures par semaine)', { exact: true }).fill('43.5');
    await page.getByRole('combobox', { name: 'Moyenne sur douze semaines dépassée', exact: true }).selectOption('BLOCK');
    const assignments = page.getByRole('region', { name: 'Affectations datées', exact: true });
    await expect(assignments.getByRole('button', { name: 'Ajouter l’affectation', exact: true })).toBeDisabled();
    await expect(assignments).toContainText('Enregistrez les horaires modifiés');
    const cycles = page.getByRole('region', { name: 'Cycles nommés', exact: true });
    await cycles.getByRole('button', { name: 'Ajouter un cycle nommé', exact: true }).click();
    await cycles.getByRole('textbox', { name: 'Nom du cycle', exact: true }).fill('Bureau du matin');
    await cycles.locator('input[type="date"]').fill(start);
    await cycles.getByRole('combobox', { name: 'Jour 1', exact: true }).selectOption('AM');
    const morning = page.getByRole('group', { name: 'Créneau AM', exact: true });
    await morning.getByRole('button', { name: 'Ajouter une pause horodatée', exact: true }).click();
    await morning.getByLabel('Début pause 1', { exact: true }).fill('10:00');
    await morning.getByRole('spinbutton', { name: 'Durée (minutes)', exact: true }).fill('15');
    const needs = page.getByRole('region', { name: 'Besoins datés et pointes', exact: true });
    await needs.getByRole('button', { name: 'Ajouter un besoin daté', exact: true }).click();
    await needs.getByLabel('Du', { exact: true }).fill(start);
    await needs.getByLabel('Au', { exact: true }).fill(start);
    await needs.getByLabel('Début plage', { exact: true }).fill('09:00');
    await needs.getByLabel('Fin plage', { exact: true }).fill('10:00');
    await needs.getByRole('spinbutton', { name: 'Personnes requises', exact: true }).fill('1');
    await page.getByRole('button', { name: 'Enregistrer une révision datée', exact: true }).click();
    expect(unexpectedDialogs, 'Sauvegarder les réglages ne doit pas demander d’abandonner les modifications.').toEqual([]);
    await expect.poll(async () => (await client.query('SELECT version FROM "TeamPlanningConfig" WHERE "teamId"=$1 ORDER BY version DESC LIMIT 1', [teamId])).rows[0]?.version).toBe(2);
    const saved = (await client.query('SELECT settings FROM "TeamPlanningConfig" WHERE "teamId"=$1 AND version=2', [teamId])).rows[0].settings;
    expect(saved.maxAverageWeekMinutes).toBe(2610);
    expect(saved.averageWeeklyHoursSeverity).toBe('BLOCK');
    expect(saved.namedCycles).toEqual([{ code: 'C1', label: 'Bureau du matin', anchorDate: start, days: ['AM'] }]);
    expect(saved.slots.find((slot: { code: string }) => slot.code === 'AM')).toMatchObject({ breakMinutes: 15, plannedBreaks: [{ startMinute: 600, dayOffset: 0, durationMinutes: 15 }] });
    expect(saved.coverageOverrides).toEqual([expect.objectContaining({ startDate: start, endDate: start, slotCode: 'AM', positionCode: 'GENERAL', required: 1, startMinute: 540, endMinute: 600, endDayOffset: 0 })]);
    await expect(assignments.getByRole('button', { name: 'Ajouter l’affectation', exact: true })).toBeEnabled();
    await expect(assignments.getByRole('combobox', { name: 'Cycle de la personne', exact: true }).locator('option[value="C1"]')).toHaveCount(1);
    await assignments.getByRole('combobox', { name: 'Collaborateur', exact: true }).selectOption(userId);
    await assignments.getByLabel('Début d’affectation', { exact: true }).fill(start);
    await assignments.getByLabel('Fin (facultative)', { exact: true }).fill(start);
    await assignments.getByRole('combobox', { name: 'Cycle de la personne', exact: true }).selectOption('C1');
    await assignments.getByRole('button', { name: 'Ajouter l’affectation', exact: true }).click();
    expect(unexpectedDialogs, 'Enregistrer l’affectation ne doit pas déclencher une confirmation de navigation.').toEqual([]);
    await expect.poll(async () => (await client.query('SELECT "cycleCode" FROM "TeamCycleAssignment" WHERE "organizationId"=$1 AND "userId"=$2', [organizationId, userId])).rows[0]?.cycleCode).toBe('C1');
    await expect(assignments.getByRole('button', { name: 'Terminer', exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') {
      await cycles.screenshot({ path: testInfo.outputPath('planning-named-cycles.png') });
      await morning.screenshot({ path: testInfo.outputPath('planning-breaks.png') });
      await needs.screenshot({ path: testInfo.outputPath('planning-dated-coverage.png') });
    }
    await page.goto(`/planning-equipe?equipe=${teamId}&debut=${start}&fin=${start}`);
    await expect(page.getByLabel('Début du brouillon', { exact: true })).toBeEnabled();
    await page.getByLabel('Début du brouillon', { exact: true }).fill(start);
    await page.getByLabel('Fin du brouillon', { exact: true }).fill(start);
    await page.getByRole('textbox', { name: 'Nom du nouveau scénario', exact: true }).fill(name);
    await page.getByRole('button', { name: 'Générer un brouillon', exact: true }).click();
    const draft = page.getByRole('region', { name: `Brouillon du ${start}`, exact: true });
    await expect(draft.getByRole('heading')).toContainText(name);
    const renameField = await draft.getByRole('textbox', { name: 'Nom du scénario', exact: true }).boundingBox();
    expect(renameField).not.toBeNull();
    if (isMobile) expect(renameField!.width).toBeGreaterThanOrEqual(200);
    for (const buttonName of ['Renommer', 'Archiver ce brouillon']) {
      const button = await draft.getByRole('button', { name: buttonName, exact: true }).boundingBox();
      expect(button).not.toBeNull();
      const overlaps = renameField!.x < button!.x + button!.width && renameField!.x + renameField!.width > button!.x
        && renameField!.y < button!.y + button!.height && renameField!.y + renameField!.height > button!.y;
      expect(overlaps, `Le champ du scénario ne doit pas être recouvert par ${buttonName}`).toBe(false);
    }

    const storedDraft = (await client.query('SELECT id,name,status FROM "TeamPlanningDraft" WHERE "organizationId"=$1', [organizationId])).rows[0];
    expect(storedDraft).toMatchObject({ name, status: 'DRAFT' });
    const rows = (await client.query('SELECT "slotCode","plannedBreaks" FROM "TeamShift" WHERE "draftId"=$1', [storedDraft.id])).rows;
    expect(rows).toEqual([{ slotCode: 'AM', plannedBreaks: [{ startMinute: 600, dayOffset: 0, durationMinutes: 15 }] }]);
    const pendingName = `${name} à confirmer`;
    await draft.getByRole('textbox', { name: 'Nom du scénario', exact: true }).fill(pendingName);
    await draft.getByRole('button', { name: /^Modifier le service de Camille Planning,/ }).click();
    const editor = page.getByRole('dialog', { name: 'Modifier un service du brouillon', exact: true });
    await editor.getByLabel('Fin du service', { exact: true }).fill('12:15');
    await editor.getByRole('button', { name: 'Enregistrer le service', exact: true }).click();
    expect(unexpectedDialogs, 'Sauvegarder le service doit conserver le nom en cours de saisie.').toEqual([]);
    await expect.poll(async () => (await client.query('SELECT "endMinute" FROM "TeamShift" WHERE "draftId"=$1', [storedDraft.id])).rows[0]?.endMinute).toBe(735);
    await expect(editor).toHaveCount(0);
    await expect(draft.getByRole('textbox', { name: 'Nom du scénario', exact: true })).toHaveValue(pendingName);
    expect((await client.query('SELECT name FROM "TeamPlanningDraft" WHERE id=$1', [storedDraft.id])).rows[0].name).toBe(name);
    // Revenir explicitement au nom enregistré avant de tester les navigations.
    await draft.getByRole('textbox', { name: 'Nom du scénario', exact: true }).fill(name);
    const search = page.getByRole('region', { name: 'Retrouver les scénarios', exact: true });
    await search.getByRole('searchbox', { name: 'Rechercher un nom ou une date', exact: true }).fill('Scénario absent');
    await search.getByRole('button', { name: 'Rechercher', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Aucun scénario correspondant', exact: true })).toBeVisible();
    await search.getByRole('searchbox', { name: 'Rechercher un nom ou une date', exact: true }).fill('Renfort pilote');
    await search.getByRole('button', { name: 'Rechercher', exact: true }).click();
    await expect(draft).toBeVisible();
    await draft.getByRole('button', { name: 'Archiver ce brouillon', exact: true }).click();
    await expect.poll(async () => (await client.query('SELECT status FROM "TeamPlanningDraft" WHERE id=$1', [storedDraft.id])).rows[0]?.status).toBe('ARCHIVED');
    await search.getByRole('combobox', { name: 'État', exact: true }).selectOption('1');
    await search.getByRole('button', { name: 'Rechercher', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Restaurer ce scénario', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Restaurer ce scénario', exact: true }).click();
    await expect(draft).toBeVisible();
    expect(unexpectedDialogs).toEqual([]);
    expect((await client.query('SELECT name,status,version FROM "TeamPlanningDraft" WHERE id=$1', [storedDraft.id])).rows[0]).toEqual({ name, status: 'DRAFT', version: 4 });
    expect((await client.query('SELECT "slotCode","plannedBreaks" FROM "TeamShift" WHERE "draftId"=$1', [storedDraft.id])).rows).toEqual(rows);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') {
      await draft.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath('planning-advanced-viewport.png') });
      await draft.screenshot({ path: testInfo.outputPath('planning-advanced-draft.png') });
    }

});
