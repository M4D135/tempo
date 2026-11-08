// R7 — « Contrat temporaire » dans la fiche compte : rangé avec l'emploi et le
// rattachement, visible et filtrable dans la liste, tracé avant/après, et
// saisie conservée après un refus. Organisation isolée, données synthétiques.
import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { hashPassword } from '../../src/server/auth-password';
import { E2E_PASSWORD, projectDatabaseUrl } from './environment';

const HELP = 'Repère discret dans le calendrier, visible par les responsables et l’administration';

let client: pg.Client;
test.beforeAll(async ({}, testInfo) => {
  client = new pg.Client({ connectionString: projectDatabaseUrl(testInfo.project.name) });
  await client.connect();
});
test.afterAll(async () => { await client?.end(); });

async function fixture() {
  const run = randomUUID().slice(0, 8);
  const orgId = `contrat-temporaire-${randomUUID()}`;
  const adminId = randomUUID();
  const memberId = randomUUID();
  const adminEmail = `contrat-temporaire-admin-${run}@tempo.test`;
  const memberEmail = `contrat-temporaire-iris-${run}@tempo.test`;
  await client.query('INSERT INTO "Organization" (id,name,slug,"updatedAt") VALUES ($1,$2,$1,NOW())', [orgId, 'Contrat temporaire (vérification)']);
  await client.query(
    'INSERT INTO "User" (id,"organizationId",email,"firstName","lastName",role,"isSuperAdmin","passwordHash","updatedAt") VALUES ($1,$2,$3,\'Camille\',\'Admin\',\'ADMIN\',true,$4,NOW())',
    [adminId, orgId, adminEmail, await hashPassword(E2E_PASSWORD)],
  );
  await client.query(
    'INSERT INTO "User" (id,"organizationId",email,"firstName","lastName","displayName",role,"updatedAt") VALUES ($1,$2,$3,\'Iris\',\'Intérim\',\'Iris Intérim\',\'EMPLOYEE\',NOW())',
    [memberId, orgId, memberEmail],
  );
  const cleanup = async () => {
    await client.query('DELETE FROM "Session" WHERE "userId" IN (SELECT id FROM "User" WHERE "organizationId"=$1)', [orgId]);
    await client.query('DELETE FROM "AuditEvent" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "Notification" WHERE "userId" IN (SELECT id FROM "User" WHERE "organizationId"=$1)', [orgId]);
    await client.query('DELETE FROM "User" WHERE "organizationId"=$1', [orgId]);
    await client.query('DELETE FROM "Organization" WHERE id=$1', [orgId]);
  };
  return { orgId, adminEmail, memberId, memberEmail, cleanup };
}

async function login(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
}

const temporaryCheckbox = (page: Page) => page
  .getByRole('group', { name: 'Emploi et rattachement' })
  .getByRole('checkbox', { name: 'Contrat temporaire', exact: true });

test('le contrat temporaire se règle avec l’emploi, se voit dans la liste et se trace @mobile', async ({ page }) => {
  const data = await fixture();
  try {
    await login(page, data.adminEmail);
    await page.goto('/admin/utilisateurs');
    const row = page.getByRole('button').filter({ hasText: data.memberEmail });
    const adminRow = page.getByRole('button').filter({ hasText: data.adminEmail });
    await expect(row).toBeVisible();
    await expect(row.getByText('Contrat temporaire', { exact: true })).toHaveCount(0);
    // Aucun compte concerné : pas de filtre sans effet.
    await expect(page.getByRole('button', { name: /^Contrat temporaire/ })).toHaveCount(0);

    await row.click();
    const checkbox = temporaryCheckbox(page);
    await expect(checkbox).not.toBeChecked();
    await expect(checkbox).toHaveAccessibleDescription(HELP);
    // La case n'est plus rangée parmi les accès et responsabilités.
    await expect(page.getByRole('group', { name: 'Accès et responsabilités' }).getByRole('checkbox', { name: 'Contrat temporaire' })).toHaveCount(0);
    // Au clavier.
    await checkbox.focus();
    await page.keyboard.press('Space');
    await expect(checkbox).toBeChecked();
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Enregistrer', exact: true })).toHaveCount(0);

    // Le statut apparaît dans la liste, et un filtre permet de n'afficher que ces comptes.
    await expect(row.getByText('Contrat temporaire', { exact: true })).toBeVisible();
    const filter = page.getByRole('button', { name: /^Contrat temporaire/ });
    await expect(filter).toHaveAccessibleName('Contrat temporaire (1 compte)');
    await expect(filter).toHaveAttribute('aria-pressed', 'false');
    await filter.click();
    await expect(filter).toHaveAttribute('aria-pressed', 'true');
    await expect(row).toBeVisible();
    await expect(adminRow).toHaveCount(0);
    await filter.click();
    await expect(filter).toHaveAttribute('aria-pressed', 'false');
    await expect(adminRow).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // Réenregistrer sans changement ne trace pas de bascule ; décocher la trace.
    await row.click();
    await expect(temporaryCheckbox(page)).toBeChecked();
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Enregistrer', exact: true })).toHaveCount(0);
    await row.click();
    await temporaryCheckbox(page).uncheck();
    await page.getByRole('button', { name: 'Enregistrer', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Enregistrer', exact: true })).toHaveCount(0);
    await expect(row.getByText('Contrat temporaire', { exact: true })).toHaveCount(0);

    const { rows } = await client.query<{ data: Record<string, unknown> }>(
      'SELECT data FROM "AuditEvent" WHERE "organizationId"=$1 AND action=\'user.update\' AND "subjectId"=$2 ORDER BY "createdAt", id',
      [data.orgId, data.memberId],
    );
    expect(rows).toHaveLength(3);
    expect(rows.map((event) => event.data.temporaryContract ?? null)).toEqual([
      { from: false, to: true },
      null,
      { from: true, to: false },
    ]);
  } finally {
    await data.cleanup();
  }
});

test('après un refus, la fiche garde la saisie, case Contrat temporaire comprise @mobile', async ({ page }) => {
  const data = await fixture();
  try {
    await login(page, data.adminEmail);
    await page.goto('/admin/utilisateurs');
    await page.getByRole('button', { name: 'Nouvel utilisateur' }).click();
    await page.getByLabel('Prénom', { exact: true }).fill('Noé');
    // Adresse déjà utilisée : la création est refusée.
    await page.getByLabel('Email', { exact: true }).fill(data.memberEmail);
    await temporaryCheckbox(page).check();
    await page.getByRole('button', { name: 'Créer le compte' }).click();
    await expect(page.getByText('Un enregistrement identique existe déjà (doublon).')).toBeVisible();
    await expect(page.getByLabel('Prénom', { exact: true })).toHaveValue('Noé');
    await expect(page.getByLabel('Email', { exact: true })).toHaveValue(data.memberEmail);
    await expect(temporaryCheckbox(page)).toBeChecked();
    const { rows } = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM "User" WHERE "organizationId"=$1', [data.orgId]);
    expect(rows[0].n).toBe(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally {
    await data.cleanup();
  }
});
