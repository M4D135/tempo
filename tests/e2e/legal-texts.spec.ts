import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD, projectBaseUrl } from './environment';

// Constat R3 (rapport H §4 et §9) : textes publics saisis par l'administration.
// Sans texte : 404 et aucun lien. Une fois publié : liens en pied de vitrine,
// sous le formulaire de demande de compte, dans le profil, et lien discret à
// l'ouverture de la badgeuse tant que le texte n'a pas été consulté.

const PRIVACY = '## Responsable du traitement\nNovaTech, service des ressources humaines.\n\n## Données traitées\n- identité\n- pointages';

async function login(page: Page, email: string) {
  page.setDefaultTimeout(15_000);
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
  await page.waitForURL('**/accueil');
}

async function saveText(page: Page, label: string, body: string, confirmation: string) {
  const field = page.getByLabel(label, { exact: true });
  await field.fill(body);
  const form = page.locator('form').filter({ has: field });
  await form.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(form.getByRole('status').filter({ hasText: confirmation })).toBeVisible();
}

async function noOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
}

test('textes publics : aucun par défaut, puis liens et badgeuse @mobile', async ({ page, browser }, testInfo) => {
  test.setTimeout(90_000);
  await login(page, 'admin@tempo.local');
  await page.goto('/admin/textes-publics');
  await expect(page.getByText('Tempo ne fournit aucun texte par défaut')).toBeVisible();
  await expect(page.getByText('Non publié', { exact: true })).toHaveCount(2);

  const visitor = await browser.newContext({ baseURL: projectBaseUrl(testInfo.project.name), viewport: page.viewportSize() ?? undefined });
  const publicPage = await visitor.newPage();
  try {
    expect((await publicPage.goto('/confidentialite?espace=novatech'))?.status()).toBe(404);
    expect((await publicPage.goto('/accessibilite'))?.status()).toBe(404);
    await publicPage.goto('/');
    await expect(publicPage.getByRole('contentinfo').getByRole('link', { name: 'Données personnelles' })).toHaveCount(0);

    await saveText(page, 'Information sur les données personnelles', PRIVACY, 'Texte enregistré et publié.');
    await expect(page.getByRole('link', { name: 'voir la page publique' })).toHaveAttribute('href', '/confidentialite?espace=novatech');

    // Vitrine : seul le texte publié est lié, sans débordement horizontal.
    await publicPage.goto('/');
    const footer = publicPage.getByRole('contentinfo');
    await expect(footer.getByRole('link', { name: 'Données personnelles' })).toHaveAttribute('href', '/confidentialite?espace=novatech');
    await expect(footer.getByRole('link', { name: 'Accessibilité' })).toHaveCount(0);
    await noOverflow(publicPage);
    await footer.getByRole('link', { name: 'Données personnelles' }).click();
    await publicPage.waitForURL('**/confidentialite?espace=novatech');
    await expect(publicPage.getByRole('heading', { level: 1, name: 'Vos données personnelles' })).toBeVisible();
    await expect(publicPage.getByText('NovaTech', { exact: true })).toBeVisible();
    await expect(publicPage.getByRole('heading', { level: 2, name: 'Responsable du traitement' })).toBeVisible();
    await expect(publicPage.getByRole('listitem').filter({ hasText: 'pointages' })).toBeVisible();
    await noOverflow(publicPage);
    expect((await publicPage.goto('/accessibilite?espace=novatech'))?.status()).toBe(404);

    // Formulaire public de demande de compte.
    await publicPage.goto('/demande-compte?espace=novatech');
    await expect(publicPage.getByRole('link', { name: 'Données personnelles' })).toHaveAttribute('href', '/confidentialite?espace=novatech');

    // Page de connexion, entrée principale des salariés.
    await publicPage.goto('/login');
    await expect(publicPage.getByRole('list', { name: 'Textes de l’organisation' }).getByRole('link', { name: 'Données personnelles' })).toHaveAttribute('href', '/confidentialite?espace=novatech');
    await noOverflow(publicPage);
  } finally {
    await visitor.close();
  }

  // Badgeuse : lien discret jusqu'à la consultation du texte, puis profil.
  const collaborator = await browser.newContext({ baseURL: projectBaseUrl(testInfo.project.name), viewport: page.viewportSize() ?? undefined });
  const staff = await collaborator.newPage();
  try {
    await login(staff, 'collaborateur@tempo.local');
    // Pied de chaque page de l'application connectée.
    await expect(staff.getByRole('list', { name: 'Textes de l’organisation' }).getByRole('link', { name: 'Données personnelles' })).toHaveAttribute('href', '/confidentialite?espace=novatech');
    await noOverflow(staff);
    await staff.goto('/pointage');
    const hint = staff.getByRole('note').filter({ hasText: 'Votre organisation a publié une information sur vos données personnelles' });
    await expect(hint).toBeVisible();
    await hint.getByRole('link', { name: 'la consulter' }).click();
    await staff.waitForURL('**/confidentialite?espace=novatech&retour=%2Fpointage');
    await staff.goto('/pointage');
    await expect(staff.getByRole('heading', { level: 1, name: 'Badgeuse' })).toBeVisible();
    await expect(hint).toHaveCount(0);
    await staff.goto('/profil');
    // Carte « Vos données » du profil, avec l'export personnel, et non plus
    // la carte de l'anniversaire (relecture croisée, défaut 15) ; le pied de
    // page porte le même lien.
    const dataCardLink = staff.locator('#profil-donnees').getByRole('link', { name: 'Données personnelles' });
    await expect(dataCardLink).toHaveAttribute('href', '/confidentialite?espace=novatech');
    await expect(staff.locator('#profil-informations').getByRole('link', { name: 'Données personnelles' })).toHaveCount(0);
    await expect(staff.locator('main > footer').getByRole('link', { name: 'Données personnelles' })).toHaveCount(1);
    // Cible tactile de 44 px, comme au pied de la vitrine (règle U8, défaut 11).
    expect((await dataCardLink.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  } finally {
    await collaborator.close();
  }

  // Retrait : la page disparaît de nouveau.
  await saveText(page, 'Information sur les données personnelles', '', 'Texte retiré');
  expect((await page.goto('/confidentialite?espace=novatech'))?.status()).toBe(404);
});
