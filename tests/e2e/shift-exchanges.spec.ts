import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { addDays, isoWeekday, todayISO } from '../../src/lib/dates';
import { defaultTeamPlanningSettings } from '../../src/server/domain/team-planning';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

// Seule la préparation utilise SQL, dans la base jetable du projet en cours.
// Proposition, accord et décision empruntent les écrans et actions réels.
let client: pg.Client;
let fixture: { teamId: string; organizationId: string } | undefined;
test.use({ actionTimeout: 10_000 });
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
// Le teardown a son propre délai : un timeout navigateur ne doit pas fermer la
// connexion SQL au milieu du nettoyage ni masquer l'étape qui a échoué.
test.afterEach(async () => {
  if (!fixture) return;
  const { teamId, organizationId } = fixture;
  await client.query('DELETE FROM "Notification" WHERE "actionUrl" LIKE $1', [`%${teamId}%`]);
  await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1 AND (data->>\'teamId\'=$2 OR "subjectId" IN (SELECT id FROM "ShiftSwapRequest" WHERE "teamId"=$2))', [organizationId, teamId]);
  await client.query('DELETE FROM "ShiftSwapRequest" WHERE "teamId"=$1', [teamId]);
  await client.query('DELETE FROM "TeamShift" WHERE "teamId"=$1', [teamId]);
  await client.query('DELETE FROM "TeamPlanningDraft" WHERE "teamId"=$1', [teamId]);
  await client.query('DELETE FROM "TeamPlanningConfig" WHERE "teamId"=$1', [teamId]);
  await client.query('DELETE FROM "Team" WHERE id=$1', [teamId]);
  fixture = undefined;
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

for (const retract of [false, true]) test(`${retract ? 'retrait de l’accord avant validation, au clavier' : 'échange appliqué seulement après accord du collègue et validation du responsable'} @release`, async ({ page }, testInfo) => {
  const teamId = `release-swaps-${randomUUID()}`;
  const draftId = randomUUID();
  const offeredId = randomUUID();
  const requestedId = randomUUID();
  const people = (await client.query<{ id: string; organizationId: string; email: string }>(
    'SELECT id, "organizationId", email FROM "User" WHERE email = ANY($1::text[])',
    [['manager@tempo.local', 'collaborateur@tempo.local', 'hugo.vincent@tempo.local']],
  )).rows;
  const manager = people.find((person) => person.email === 'manager@tempo.local')!;
  const owner = people.find((person) => person.email === 'collaborateur@tempo.local')!;
  const colleague = people.find((person) => person.email === 'hugo.vincent@tempo.local')!;
  expect(people).toHaveLength(3);
  expect(owner.organizationId).toBe(manager.organizationId);
  expect(colleague.organizationId).toBe(manager.organizationId);

  const absences = (await client.query<{ startDate: string; endDate: string }>(
    `SELECT "startDate", "endDate" FROM "LeaveRequest"
     WHERE "organizationId"=$1 AND "userId"=ANY($2::text[])
       AND status IN ('APPROVED','PENDING','CHANGES_REQUESTED','CANCELLATION_PENDING','SHORTEN_PENDING')`,
    [manager.organizationId, [owner.id, colleague.id]],
  )).rows;
  const assignments = (await client.query<{ date: string }>(
    `SELECT s.date FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId"
     WHERE s."organizationId"=$1 AND s."userId"=ANY($2::text[]) AND s.active=true AND d.status='PUBLISHED'`,
    [manager.organizationId, [owner.id, colleague.id]],
  )).rows;
  // Une semaine libre évite de dépendre du calendrier relatif des fixtures seed.
  const dates = Array.from({ length: 365 }, (_, index) => addDays(todayISO('UTC'), 20 + index));
  const start = dates.find((date) => isoWeekday(date) === 1
    && [date, addDays(date, 2)].every((day) => !absences.some((absence) => absence.startDate <= day && absence.endDate >= day))
    && !assignments.some((shift) => shift.date >= addDays(date, -2) && shift.date <= addDays(date, 8)));
  if (!start) throw new Error('Aucune semaine synthétique disponible pour l’échange.');
  const end = addDays(start, 2);
  const settings = { ...defaultTeamPlanningSettings(start, 'UTC'), mode: 'CYCLE', respectHolidays: false,
    slots: [{ code: 'DAY', label: 'Journée', startMinute: 480, endMinute: 960, endDayOffset: 0, breakMinutes: 30 }],
    positions: [{ code: 'GENERAL', label: 'Poste', skillIds: [], minimumBySlot: { DAY: 0 } }],
    cycle: { anchorDate: start, days: ['DAY', null] } };
  const url = `/planning-equipe/echanges?equipe=${teamId}&debut=${start}&fin=${end}`;
  const readShifts = async () => (await client.query<{ id: string; userId: string; version: number; active: boolean }>(
    'SELECT id,"userId",version,active FROM "TeamShift" WHERE "teamId"=$1 ORDER BY date,id', [teamId],
  )).rows;
  const readSwap = async () => (await client.query<{ id: string; status: string; version: number; decidedById: string | null }>(
    'SELECT id,status,version,"decidedById" FROM "ShiftSwapRequest" WHERE "teamId"=$1', [teamId],
  )).rows;
  const originalShifts = [
    { id: offeredId, userId: owner.id, version: 1, active: true },
    { id: requestedId, userId: colleague.id, version: 1, active: true },
  ];
  fixture = { teamId, organizationId: manager.organizationId };
  await client.query('INSERT INTO "Team" (id,"organizationId",name,"managerId") VALUES ($1,$2,$3,$4)',
    [teamId, manager.organizationId, 'Équipe échanges synthétiques', manager.id]);
  for (const person of [owner, colleague]) await client.query('INSERT INTO "TeamMembership" (id,"teamId","userId") VALUES ($1,$2,$3)', [randomUUID(), teamId, person.id]);
  await client.query(`INSERT INTO "TeamPlanningConfig" (id,"organizationId","teamId","effectiveFrom",mode,"timeZone",settings,"createdById","updatedAt")
    VALUES ($1,$2,$3,$4,'CYCLE','UTC',$5::jsonb,$6,NOW())`, [randomUUID(), manager.organizationId, teamId, start, JSON.stringify(settings), manager.id]);
  await client.query(`INSERT INTO "TeamPlanningDraft" (id,"organizationId","teamId","startDate","endDate","configVersion","settingsSnapshot",status,"createdById","publishedById","publishedAt","updatedAt")
    VALUES ($1,$2,$3,$4,$5,1,$6::jsonb,'PUBLISHED',$7,$7,NOW(),NOW())`,
  [draftId, manager.organizationId, teamId, start, end, JSON.stringify({ revisions: [{ version: 1, effectiveFrom: start, settings }] }), manager.id]);
  for (const [id, personId, date] of [[offeredId, owner.id, start], [requestedId, colleague.id, end]]) {
    await client.query(`INSERT INTO "TeamShift" (id,"organizationId","teamId","draftId","userId",date,"slotCode","positionCode","startMinute","endMinute","breakMinutes","timeZone","startsAt","endsAt",active,"updatedAt")
      VALUES ($1,$2,$3,$4,$5,$6,'DAY','GENERAL',480,960,30,'UTC',$7,$8,true,NOW())`,
    [id, manager.organizationId, teamId, draftId, personId, date, `${date}T08:00:00Z`, `${date}T16:00:00Z`]);
  }

  await login(page, owner.email);
  await page.goto(url);
  const proposal = page.getByRole('region', { name: 'Proposer un échange', exact: true });
  await expect(proposal).toBeVisible();
  await proposal.getByLabel(/^Mon créneau/).selectOption(offeredId);
  await proposal.getByLabel(/^Créneau du collègue/).selectOption(requestedId);
  await proposal.getByLabel('Message au collègue et au responsable (facultatif)').fill('Échange synthétique pour organiser la semaine ensemble.');
  await proposal.getByRole('button', { name: 'Demander l’accord du collègue', exact: true }).click();
  await expect(page.getByText('Accord du collègue attendu', { exact: true })).toBeVisible();
  const initial = await readSwap();
  expect(initial).toHaveLength(1);
  expect(initial[0]).toMatchObject({ status: 'PEER_PENDING', version: 1, decidedById: null });
  expect(await readShifts()).toEqual(originalShifts);
  const card = page.locator(`[id="${initial[0].id}"]`);
  await expect(card.getByRole('button', { name: 'J’accepte cet échange', exact: true })).toHaveCount(0);

  await login(page, colleague.email);
  await page.goto(url);
  await card.getByRole('button', { name: 'J’accepte cet échange', exact: true }).click();
  await expect(card.getByText('Validation du responsable attendue', { exact: true })).toBeVisible();
  expect((await readSwap())[0]).toMatchObject({ status: 'MANAGER_PENDING', version: 2, decidedById: null });
  expect(await readShifts()).toEqual(originalShifts);
  await expect(card.getByRole('button', { name: 'Valider et appliquer l’échange', exact: true })).toHaveCount(0);

  if (retract) {
    const withdraw = card.getByRole('button', { name: 'Retirer mon accord', exact: true });
    await withdraw.focus(); await withdraw.press('Enter');
    await expect(card.getByText('Échange refusé', { exact: true })).toBeVisible();
    expect((await readSwap())[0]).toMatchObject({ status: 'DECLINED', version: 3, decidedById: null });
    expect(await readShifts()).toEqual(originalShifts);
    await login(page, manager.email); await page.goto(url);
    await expect(card.getByRole('button', { name: 'Valider et appliquer l’échange', exact: true })).toHaveCount(0);
    return;
  }

  await login(page, manager.email);
  await page.goto(url);
  await card.getByRole('button', { name: 'Valider et appliquer l’échange', exact: true }).click();
  await expect(card.getByText('Échange appliqué', { exact: true })).toBeVisible();
  expect((await readSwap())[0]).toMatchObject({ status: 'APPROVED', version: 3, decidedById: manager.id });
  expect(await readShifts()).toEqual([
    { id: offeredId, userId: colleague.id, version: 2, active: true },
    { id: requestedId, userId: owner.id, version: 2, active: true },
  ]);
  await expect(card.getByRole('button', { name: 'Valider et appliquer l’échange', exact: true })).toHaveCount(0);
  if (process.env.E2E_CAPTURE_SCREENSHOTS === '1') await card.screenshot({ path: testInfo.outputPath('swap-approved.png') });
});
