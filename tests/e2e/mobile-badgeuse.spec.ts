// Lot 18 (rapport F, « Faits demandés » : Mobile/PWA) : Tempo s'installe sur
// un téléphone et la badgeuse est dans la barre mobile des personnes dont
// l'équipe a le pointage web ; elle reste derrière « Plus » pour les autres.
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { hashPassword } from '../../src/server/auth-password';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
test.afterAll(async () => { await client?.end(); });

async function fixture() {
  const orgId = `mobile-badgeuse-${randomUUID()}`;
  const clockTeamId = randomUUID(); const officeTeamId = randomUUID();
  const clocker = { id: randomUUID(), email: `badgeuse-${randomUUID()}@tempo.test` };
  const office = { id: randomUUID(), email: `bureau-${randomUUID()}@tempo.test` };
  const mixed = { id: randomUUID(), email: `mixte-${randomUUID()}@tempo.test` };
  const passwordHash = await hashPassword(E2E_PASSWORD);
  await client.query('INSERT INTO "Organization" (id,name,slug,"updatedAt") VALUES ($1,$2,$1,NOW())', [orgId, 'Badgeuse mobile de vérification']);
  for (const [user, firstName] of [[clocker, 'Camille'], [office, 'Dominique'], [mixed, 'Sacha']] as const) {
    await client.query('INSERT INTO "User" (id,"organizationId",email,"firstName","lastName","passwordHash","updatedAt") VALUES ($1,$2,$3,$4,\'Test\',$5,NOW())', [user.id, orgId, user.email, firstName, passwordHash]);
  }
  await client.query('INSERT INTO "Team" (id,"organizationId",name) VALUES ($1,$2,\'Atelier de vérification\'), ($3,$2,\'Bureau de vérification\')', [clockTeamId, orgId, officeTeamId]);
  await client.query('UPDATE "User" SET "primaryTeamId"=$1 WHERE id=$2', [clockTeamId, clocker.id]);
  await client.query('UPDATE "User" SET "primaryTeamId"=$1 WHERE id=$2', [officeTeamId, office.id]);
  // Équipe principale sans badgeuse web, rattachement secondaire à l'atelier.
  await client.query('UPDATE "User" SET "primaryTeamId"=$1 WHERE id=$2', [officeTeamId, mixed.id]);
  await client.query('INSERT INTO "TeamMembership" (id,"teamId","userId") VALUES ($1,$2,$3)', [randomUUID(), clockTeamId, mixed.id]);
  // Même organisation, deux règles datées : pointage web ouvert à l'atelier,
  // pointage sans badgeuse web au bureau.
  await client.query('INSERT INTO "TeamAttendancePolicy" (id,"organizationId","teamId","effectiveFrom","attendanceEnabled","webClockEnabled","createdById") VALUES ($1,$2,$3,\'2019-01-01\',true,true,$5), ($4,$2,$6,\'2019-01-01\',true,false,$5)', [randomUUID(), orgId, clockTeamId, randomUUID(), clocker.id, officeTeamId]);
  const cleanup = async () => {
    const userIds = [clocker.id, office.id, mixed.id];
    await client.query('DELETE FROM "Session" WHERE "userId" = ANY($1)', [userIds]);
    await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "Notification" WHERE "userId" = ANY($1)', [userIds]);
    await client.query('DELETE FROM "TeamAttendancePolicy" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "TeamMembership" WHERE "userId" = ANY($1)', [userIds]);
    await client.query('UPDATE "User" SET "primaryTeamId"=NULL WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "Team" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "User" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "Organization" WHERE id=$1', [orgId]);
  };
  return { clocker, office, mixed, cleanup };
}

async function login(page: Page, email: string) {
  page.setDefaultTimeout(15_000);
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
}

/** Cinq emplacements au plus, chacun d'au moins 44 × 44 px. */
async function expectReadableBar(page: Page) {
  const bar = page.getByRole('navigation', { name: 'Navigation mobile' });
  const slots = bar.locator('div.grid > *');
  await expect(slots).toHaveCount(5);
  for (const target of await bar.locator('a, button').all()) {
    const box = await target.boundingBox();
    expect(box && box.width >= 44 && box.height >= 44, await target.innerText()).toBe(true);
  }
  return bar;
}

test('manifeste et icônes servis sans session', async ({ request, page }) => {
  const manifest = await request.get('/manifest.webmanifest', { maxRedirects: 0 });
  expect(manifest.status()).toBe(200);
  expect(manifest.headers()['content-type']).toContain('application/manifest+json');
  const body = await manifest.json() as { start_url: string; display: string; icons: { src: string; sizes: string }[] };
  expect(body).toMatchObject({ start_url: '/accueil', display: 'standalone' });
  for (const icon of [...body.icons, { src: '/apple-icon', sizes: '180x180' }]) {
    const response = await request.get(icon.src, { maxRedirects: 0 });
    expect(response.status(), icon.src).toBe(200);
    expect(response.headers()['content-type'], icon.src).toBe('image/png');
  }
  await page.goto('/login');
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest');
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute('href', '/apple-icon');
});

test('badgeuse dans la barre mobile selon le pointage web de l’équipe @mobile', async ({ page }, testInfo) => {
  test.skip(!testInfo.project.use.isMobile, 'La barre inférieure n’existe que sur petit écran.');
  const data = await fixture();
  try {
    // Équipe avec pointage web : la badgeuse remplace le calendrier dans la barre.
    await login(page, data.clocker.email);
    let bar = await expectReadableBar(page);
    await expect(bar.getByRole('link', { name: 'Badgeuse' })).toBeVisible();
    await expect(bar.getByRole('link', { name: 'Calendrier' })).toHaveCount(0);
    await bar.getByRole('link', { name: 'Badgeuse' }).click();
    await page.waitForURL('**/pointage');
    await expect(bar.getByRole('link', { name: 'Badgeuse' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('heading', { level: 1, name: 'Badgeuse' })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('barre-mobile-badgeuse.png') });
    await bar.getByRole('button', { name: 'Plus' }).click();
    const more = page.getByRole('dialog', { name: 'Navigation complémentaire' });
    await expect(more.getByRole('link', { name: 'Calendrier' })).toBeVisible();
    await expect(more.getByRole('link', { name: 'Badgeuse' })).toHaveCount(0);
    await page.context().clearCookies();

    // Équipe sans pointage web : barre inchangée, badgeuse derrière « Plus ».
    await login(page, data.office.email);
    bar = await expectReadableBar(page);
    await expect(bar.getByRole('link', { name: 'Calendrier' })).toBeVisible();
    await expect(bar.getByRole('link', { name: 'Badgeuse' })).toHaveCount(0);
    await bar.getByRole('button', { name: 'Plus' }).click();
    await expect(page.getByRole('dialog', { name: 'Navigation complémentaire' }).getByRole('link', { name: 'Badgeuse' })).toBeVisible();
  } finally {
    await data.cleanup();
  }
});

test('la badgeuse de la barre ouvre l’équipe qui a le pointage web @mobile', async ({ page }, testInfo) => {
  test.skip(!testInfo.project.use.isMobile, 'La barre inférieure n’existe que sur petit écran.');
  const data = await fixture();
  try {
    // Relecture : l'équipe principale n'a pas la badgeuse web, l'équipe
    // secondaire l'a. L'entrée de la barre doit mener à une badgeuse utilisable.
    await login(page, data.mixed.email);
    const bar = await expectReadableBar(page);
    await bar.getByRole('link', { name: 'Badgeuse' }).click();
    await page.waitForURL(/\/pointage(\?|$)/);
    await expect(bar.getByRole('link', { name: 'Badgeuse' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('combobox', { name: 'Équipe' })).toHaveValue(/.+/);
    await expect(page.getByRole('combobox', { name: 'Équipe' }).locator('option:checked')).toHaveText('Atelier de vérification');
    await expect(page.getByRole('button', { name: /Entrée/ })).toBeVisible();
    await expect(page.getByText('Le pointage web est désactivé pour cette équipe', { exact: false })).toHaveCount(0);
  } finally {
    await data.cleanup();
  }
});
