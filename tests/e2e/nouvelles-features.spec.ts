import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD as PASSWORD } from './environment';

async function login(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill(email);
  await page.getByLabel('Mot de passe').fill(PASSWORD);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await page.waitForURL('**/accueil');
}

test.describe('Messagerie', () => {
  test('envoyer un message et le voir côté destinataire', async ({ page, browser }) => {
    // Sujet unique par run : les résidus d'exécutions précédentes ne perturbent pas le test.
    const tag = `Test e2e ${Date.now()}`;
    const body = `Message de test e2e ${Date.now()} — à ignorer.`;
    await login(page, 'collaborateur@tempo.local');
    await page.goto('/messagerie/envoyer');
    await page.getByPlaceholder('Rechercher une personne…').fill('Nicolas');
    await page.getByRole('option', { name: /Nicolas Bertrand/ }).click();
    await page.getByPlaceholder('Objet du message').fill(tag);
    await page.getByPlaceholder('Votre message…').fill(body);
    await page.getByRole('button', { name: 'Envoyer' }).click();
    await page.waitForURL('**/messagerie');
    await expect(page.getByText('Nicolas Bertrand').first()).toBeVisible();

    // Côté destinataire : conversation visible avec le sujet affiché
    const ctx = await browser.newContext();
    const page2 = await ctx.newPage();
    await login(page2, 'manager@tempo.local');
    await page2.goto('/messagerie');
    await expect(page2.getByText(tag).first()).toBeVisible();
    // Ouvre la conversation (lien vers /messagerie/<id de Léa>, pas le bouton « Nouveau message ») et répond
    await page2.locator('a[href^="/messagerie/"]:not([href="/messagerie/envoyer"])').first().click();
    await page2.waitForURL('**/messagerie/*');
    await expect(page2.getByText(body).first()).toBeVisible();
    const replyBody = `Bien reçu ${Date.now()} (test e2e).`;
    const replyInput = page2.getByPlaceholder('Votre message…');
    await replyInput.fill(replyBody);
    await page2.getByRole('button', { name: 'Envoyer' }).click();
    await expect(replyInput).toHaveValue('');
    await expect(page2.getByText(replyBody, { exact: true })).toBeVisible();
    await ctx.close();

    // Le fil côté expéditeur contient les 2 messages
    await page.goto('/messagerie');
    await page.getByRole('link', { name: /Nicolas Bertrand/ }).click();
    await expect(page.getByText(body).first()).toBeVisible();
    await expect(page.getByText(replyBody, { exact: true })).toBeVisible();
  });

  test('la messagerie est listée dans la navigation', async ({ page }) => {
    await login(page, 'collaborateur@tempo.local');
    await expect(page.getByRole('link', { name: 'Messagerie' }).first()).toBeVisible();
  });
});

test.describe('Préférences calendrier', () => {
  test('la vue choisie est persistée entre deux visites', async ({ page }) => {
    await login(page, 'collaborateur@tempo.local');
    await page.goto('/calendrier');
    // Choisir l'affichage Liste (équivalent de l'ancienne vue Agenda)
    await page.getByLabel('Affichage', { exact: true }).selectOption('liste');
    await page.waitForURL('**/calendrier?*affichage=liste*');
    // Revenir sans paramètre : la forme liste doit être restaurée depuis le cookie
    await page.goto('/calendrier');
    await expect(page.getByLabel('Affichage', { exact: true })).toHaveValue('liste');
    // Remettre le planning pour les autres tests
    await page.getByLabel('Affichage', { exact: true }).selectOption('planning');
    await page.waitForURL('**/calendrier?*affichage=planning*');
  });

  test('le planning affiche la ligne de synthèse Présents', async ({ page }) => {
    await login(page, 'manager@tempo.local');
    await page.goto('/calendrier');
    await expect(page.getByText('Présents').first()).toBeVisible();
  });

  test('le changement de mois libère toujours l’écran de chargement', async ({ page }) => {
    await login(page, 'manager@tempo.local');
    await page.goto('/calendrier?mois=2026-08&vue=mois');

    for (const month of ['2026-09', '2026-10', '2026-11']) {
      await page.getByRole('link', { name: 'Mois suivant' }).click();
      await page.waitForURL(new RegExp(`mois=${month}`));
      await expect(page.locator('html')).not.toHaveAttribute('data-app-loading', '');
      await expect(page.getByText('Chargement…', { exact: true })).toBeHidden();
    }
  });

  test('la CSP conserve les styles dynamiques du calendrier', async ({ page }) => {
    await page.addInitScript(() => {
      const scope = window as Window & { __tempoStyleAttrViolations?: string[] };
      scope.__tempoStyleAttrViolations = [];
      window.addEventListener('securitypolicyviolation', (event) => {
        if (event.effectiveDirective === 'style-src-attr') {
          scope.__tempoStyleAttrViolations!.push(event.sample);
        }
      });
    });

    await login(page, 'manager@tempo.local');
    await page.goto('/calendrier?mois=2026-08&vue=mois');
    const dynamicColor = page.locator('[style*="background-color"]').first();
    await expect(dynamicColor).toBeVisible();
    await expect.poll(async () => dynamicColor.evaluate(
      (element) => getComputedStyle(element).backgroundColor,
    )).not.toBe('rgba(0, 0, 0, 0)');
    expect(await page.evaluate(
      () => (window as Window & { __tempoStyleAttrViolations?: string[] }).__tempoStyleAttrViolations,
    )).toEqual([]);
  });
});

test.describe('Équipe', () => {
  test('la page équipe affiche la frise hebdomadaire', async ({ page }) => {
    await login(page, 'collaborateur@tempo.local');
    await page.goto('/equipe');
    await expect(page.getByRole('heading', { name: /Équipe/ })).toBeVisible();
    await expect(page.getByText(/lun\.|mar\./).first()).toBeVisible();
  });

  test('le raccourci accueil mène au calendrier', async ({ page }) => {
    await login(page, 'collaborateur@tempo.local');
    await page.goto('/accueil');
    await page.getByRole('link', { name: /Ouvrir le calendrier/ }).click();
    await expect(page).toHaveURL(/\/calendrier(?:\?|$)/);
  });
});

test.describe('Navigation personnalisée', () => {
  test('un manager ajoute un raccourci sans saisir d’adresse', async ({ page }) => {
    await login(page, 'manager@tempo.local');

    const sidebar = page.getByRole('complementary', { name: 'Navigation principale' });
    await sidebar.getByRole('button', { name: 'Modifier' }).click();

    const pagePicker = sidebar.getByLabel('Ajouter une page');
    await expect(pagePicker).toBeVisible();
    await pagePicker.selectOption('/pilotage?vue=absences');
    await sidebar.getByRole('button', { name: 'Ajouter la page' }).click();
    await expect(sidebar.getByText('Absences à venir', { exact: true })).toBeVisible();

    await sidebar.getByRole('button', { name: 'Terminer' }).click();
    const shortcut = sidebar.getByRole('link', { name: 'Absences à venir' });
    await expect(shortcut).toHaveCount(1);
    await expect(shortcut).toHaveAttribute('href', '/pilotage?vue=absences');

    await sidebar.getByRole('button', { name: 'Modifier' }).click();
    await sidebar.getByRole('button', { name: 'Supprimer le raccourci Absences à venir' }).click();
    await expect(sidebar.getByText(/Aucun raccourci pour l’instant/)).toBeVisible();
    expect(await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )).toBe(false);
  });
});

test.describe('Rôles & permissions', () => {
  test('un admin voit les 4 rôles système', async ({ page }) => {
    await login(page, 'admin@tempo.local');
    await page.goto('/admin/roles');
    await expect(page.getByText('Administration').first()).toBeVisible();
    await expect(page.getByText('Manager').first()).toBeVisible();
    await expect(page.getByText('Employé').first()).toBeVisible();
    await expect(page.getByText('Auditeur').first()).toBeVisible();
  });

  test('un non-admin est renvoyé hors de /admin/roles', async ({ page }) => {
    await login(page, 'collaborateur@tempo.local');
    await page.goto('/admin/roles');
    await page.waitForURL('**/accueil');
  });
});

test.describe('Accueil', () => {
  test('les soldes affichent la jauge de consommation', async ({ page }) => {
    await login(page, 'collaborateur@tempo.local');
    await expect(page.getByText('Congés payés').first()).toBeVisible();
    await expect(page.getByText(/Réservés/).first()).toBeVisible();
  });

  test('le bouton Personnaliser est placé après le tableau de bord @mobile', async ({ page }) => {
    await login(page, 'collaborateur@tempo.local');

    const personalArea = page.locator('section[aria-label="Mon espace personnel"]');
    const personalize = page.getByRole('button', { name: 'Personnaliser' });
    await expect(personalArea).toBeVisible();
    await expect(personalize).toBeVisible();

    const followsDashboard = await personalize.evaluate((button) => {
      const section = document.querySelector('section[aria-label="Mon espace personnel"]');
      return !!section
        && !!(section.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    expect(followsDashboard).toBe(true);

    const [personalBox, buttonBox] = await Promise.all([
      personalArea.boundingBox(),
      personalize.boundingBox(),
    ]);
    expect(personalBox).not.toBeNull();
    expect(buttonBox).not.toBeNull();
    expect(buttonBox!.y).toBeGreaterThanOrEqual(personalBox!.y + personalBox!.height);

    expect(await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    )).toBe(false);
  });
});

test.describe('Backlog métier 04–10', () => {
  test('un collaborateur crée puis désactive une délégation', async ({ page }) => {
    await login(page, 'collaborateur@tempo.local');
    await page.goto('/profil');
    await expect(page.getByText('Délégations de pré-validation')).toBeVisible();
    await page.getByLabel('Délégataire').selectOption({ label: 'Nicolas Bertrand' });
    await page.getByLabel('Du', { exact: true }).fill('2027-01-01');
    await page.getByLabel('Au', { exact: true }).fill('2027-01-31');
    await page.getByRole('button', { name: 'Créer la délégation' }).click();
    await expect(page.getByText(/Nicolas Bertrand.*2027-01-01/)).toBeVisible();
    await page.getByRole('button', { name: 'Désactiver' }).click();
    await expect(page.getByText(/désactivée/)).toBeVisible();
  });

  test('la projection personnelle et équipe est visible', async ({ page }) => {
    await login(page, 'manager@tempo.local');
    await page.goto('/mes-conges');
    await expect(page.getByText('Projection fin de période')).toBeVisible();
    await page.getByRole('link', { name: /Voir les projections/ }).click();
    await page.waitForURL('**/projection-equipe');
    await expect(page.getByRole('heading', { name: 'Repères de repos de mes équipes' })).toBeVisible();
  });

  test('un admin configure la période CP et les acquisitions', async ({ page }) => {
    await login(page, 'admin@tempo.local');
    await page.goto('/admin/periode-conges');
    await expect(page.getByRole('heading', { name: 'Période CP et acquisitions' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Acquisition mensuelle' })).toBeVisible();
    await page.getByRole('button', { name: 'Enregistrer' }).click();
    await expect(page.getByRole('heading', { name: 'Période CP et acquisitions' })).toBeVisible();
  });
});
