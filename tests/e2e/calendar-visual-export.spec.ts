import { expect, test, type Locator, type Page, type Download } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument, PDFName } from 'pdf-lib';
import { E2E_PASSWORD } from './environment';

const ARTIFACTS_DIR = 'test-results/calendar-visual-export';
const EXPORT_BUTTON = /^Export(er PDF \/ PNG)?$/;

async function login(page: Page) {
  await page.goto('/login');
  await page.getByLabel('Adresse email').fill('admin@tempo.local');
  await page.getByLabel('Mot de passe').fill(E2E_PASSWORD);
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await page.waitForURL('**/accueil');
}

async function openExportDialog(page: Page) {
  await page.goto('/calendrier?mois=2026-11&vue=planning&equipe=toutes');
  await page.getByRole('button', { name: EXPORT_BUTTON }).click();
  const dialog = page.getByRole('dialog', { name: /Exporter le calendrier/ });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function preparePreview(dialog: Locator): Promise<Locator> {
  await dialog.getByRole('button', { name: 'Préparer l’aperçu' }).click();
  const preview = dialog.getByRole('status').filter({ hasText: 'Aperçu du périmètre' });
  await expect(preview).toBeVisible();
  return preview;
}

// Sauvegarde l'artefact hors Git (test-results, ignoré) et renvoie ses octets
// pour une vérification de contenu au-delà du simple nom de fichier.
async function capture(download: Download, name: string): Promise<Buffer> {
  mkdirSync(ARTIFACTS_DIR, { recursive: true });
  const target = join(ARTIFACTS_DIR, name);
  await download.saveAs(target);
  return readFileSync(target);
}

function pngDimensions(buffer: Buffer): { width: number; height: number } {
  // Signature PNG puis chunk IHDR : largeur en octets 16..19, hauteur 20..23.
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.subarray(0, 8).compare(signature) !== 0) throw new Error('Signature PNG absente.');
  if (buffer.subarray(12, 16).toString('ascii') !== 'IHDR') throw new Error('Chunk IHDR absent.');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function frenchInteger(text: string): number {
  return Number(text.replace(/[\s  ]/g, ''));
}

test('export calendrier : « Toutes les équipes » en PDF, un mois par page (pages, légende, état)', async ({ page }) => {
  await login(page);
  const dialog = await openExportDialog(page);
  const onScreen = await page.locator('table tbody th[scope="row"]').count();

  // Les demandes en attente sont incluses par défaut, comme à l'écran.
  await expect(dialog.getByLabel('Inclure les demandes en attente de pré-validation (NV)')).toBeChecked();
  await dialog.getByRole('button', { name: 'Mois entier' }).click();
  await expect(dialog.getByRole('button', { name: 'Mois entier' })).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByLabel('Mise en page').selectOption('month');

  const preview = await preparePreview(dialog);
  await expect(preview).toContainText('Toutes les équipes');
  await expect(preview).toContainText(/État au \d{2}\/\d{2}\/\d{4} à \d{1,2} h \d{2}/);
  const summary = (await preview.textContent()) ?? '';
  const people = Number(/(\d+) personnes?/.exec(summary)?.[1]);
  const announcedPages = Number(/PDF de (\d+) pages?/.exec(summary)?.[1]);
  // L'export reprend exactement les personnes affichées par l'écran « Toutes ».
  expect(people).toBe(onScreen);
  expect(announcedPages).toBeGreaterThanOrEqual(1);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    dialog.getByRole('button', { name: 'Télécharger' }).click(),
  ]);
  const name = download.suggestedFilename();
  expect(name).toBe('tempo-calendrier_toutes-les-equipes_2026-11-01_2026-11-30.pdf');
  await expect(dialog.getByText(`Fichier prêt : ${name}`)).toBeVisible();

  const bytes = await capture(download, name);
  expect(bytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: false });
  expect(doc.getPageCount()).toBe(announcedPages);
  const { width, height } = doc.getPage(0).getSize();
  expect(Math.round(width)).toBe(842);
  expect(Math.round(height)).toBe(595);
  expect(doc.getTitle()).toContain('Toutes les équipes');
  expect(String(doc.catalog.get(PDFName.of('Lang')))).toContain('fr-FR');
  const subject = doc.getSubject() ?? '';
  expect(subject).toMatch(/État au \d{2}\/\d{2}\/\d{4} à \d{1,2} h \d{2}/);
  expect(subject).toContain('Légende : ');
  expect(subject).toContain('Présent');
  expect(subject).toContain('F : jour férié');
  expect(subject).not.toMatch(/type:|non_travaille|hors_equipe|ferie:/);
});

test('export calendrier : PNG net aux dimensions annoncées, invalidation réelle', async ({ page }) => {
  await login(page);
  const dialog = await openExportDialog(page);

  // Aucun téléchargement n'est déclenché par la simple préparation.
  let downloaded = false;
  page.on('download', () => { downloaded = true; });

  await dialog.getByLabel('Format').selectOption('png');
  await expect(dialog.getByLabel('Mise en page')).toHaveCount(0);
  await preparePreview(dialog);
  expect(downloaded).toBe(false);

  // Modifier une entrée invalide l'aperçu : Télécharger est de nouveau désactivé.
  // Le calendrier ouvert est déjà novembre 2026 : on choisit une date réellement
  // différente de la valeur initiale, sinon le changement est un no-op.
  const auField = dialog.getByLabel('Au', { exact: true });
  const initial = await auField.inputValue();
  const different = initial === '2026-11-15' ? '2026-11-16' : '2026-11-15';
  await auField.fill(different);
  await expect(auField).toHaveValue(different);
  await expect(dialog.getByRole('button', { name: 'Télécharger' })).toBeDisabled();

  const preview = await preparePreview(dialog);
  const summary = (await preview.textContent()) ?? '';
  const match = /Image PNG de ([\d\s  ]+) × ([\d\s  ]+) pixels/.exec(summary);
  expect(match).not.toBeNull();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    dialog.getByRole('button', { name: 'Télécharger' }).click(),
  ]);
  const name = download.suggestedFilename();
  expect(name).toMatch(/^tempo-calendrier_toutes-les-equipes_\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.png$/);

  const bytes = await capture(download, name);
  const { width, height } = pngDimensions(bytes);
  expect(width).toBe(frenchInteger(match![1]));
  expect(height).toBe(frenchInteger(match![2]));
  expect(width).toBeGreaterThanOrEqual(1000);
  expect(bytes.length).toBeGreaterThan(1000);
});

test('export calendrier : la génération se suit et s’annule, la boîte de dialogue reste utilisable', async ({ page }) => {
  await login(page);
  const dialog = await openExportDialog(page);
  await dialog.getByRole('button', { name: 'Semestre' }).click();
  await dialog.getByLabel('Mise en page').selectOption('detailed');
  const preview = await preparePreview(dialog);
  await expect(preview).toContainText(/PDF de \d+ pages/);

  const downloads: Download[] = [];
  page.on('download', (download) => downloads.push(download));

  // Étape réelle de génération contrôlée depuis Playwright : le POST de trace,
  // que le composant attend avec succès avant de remettre le fichier. Retenu
  // en attente, il garantit qu'« Annuler » est cliqué pendant la génération
  // (et non après sa fin, ce qui rendait le test intermittent).
  const EXPORT_API = '**/api/v1/exports/calendrier-visuel';
  let onPostArrived!: () => void;
  const postArrived = new Promise<void>((resolve) => { onPostArrived = resolve; });
  let releasePost!: () => void;
  const postReleased = new Promise<void>((resolve) => { releasePost = resolve; });
  let onHandlerSettled!: () => void;
  const handlerSettled = new Promise<void>((resolve) => { onHandlerSettled = resolve; });
  let handlerEntered = false;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releasePost();
  };
  let holdNextPost = true;
  await page.route(EXPORT_API, async (route) => {
    if (route.request().method() !== 'POST' || !holdNextPost) {
      await route.fallback();
      return;
    }
    holdNextPost = false;
    handlerEntered = true;
    onPostArrived();
    try {
      await postReleased;
      // La requête a été abandonnée par le composant après « Annuler » : la
      // libération ne doit jamais faire échouer le test.
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }).catch(() => undefined);
    } finally {
      onHandlerSettled();
    }
  });

  try {
    await dialog.getByRole('button', { name: 'Télécharger' }).click();
    await postArrived;
    await expect(dialog.getByRole('progressbar', { name: 'Progression de la génération' })).toBeVisible();
    // Réglages verrouillés pendant le traitement, mais Annuler et Fermer restent actifs.
    await expect(dialog.getByLabel('Format')).toBeDisabled();
    await dialog.getByRole('button', { name: 'Annuler' }).click();
    await expect(dialog.getByText('Génération annulée : aucun fichier n’a été produit.')).toBeVisible();
    await expect(dialog.getByLabel('Format')).toBeEnabled();
    expect(downloads).toHaveLength(0);
  } finally {
    // Libération inconditionnelle de la route retenue, même si une assertion
    // échoue : aucun handler ne doit survivre au test.
    release();
    if (handlerEntered) await handlerSettled;
    holdNextPost = false;
    await page.unroute(EXPORT_API);
  }

  // La requête abandonnée est maintenant soldée : la génération annulée ne
  // produit toujours aucun téléchargement (rien n'arrive après coup).
  expect(downloads).toHaveLength(0);

  // Réutilisation réelle de la boîte de dialogue : un second export complet
  // aboutit. Le décompte prouve qu'aucun téléchargement tardif du premier
  // essai ne se glisse dans le second.
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    dialog.getByRole('button', { name: 'Télécharger' }).click(),
  ]);
  expect(downloads).toEqual([download]);
  const name = download.suggestedFilename();
  expect(name).toMatch(/^tempo-calendrier_toutes-les-equipes_\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.pdf$/);
  await expect(dialog.getByText(`Fichier prêt : ${name}`)).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('@mobile export calendrier : boîte de dialogue sans débordement et PDF généré', async ({ page }) => {
  await login(page);
  const dialog = await openExportDialog(page);
  const overflow = await page.evaluate(() => {
    const panel = document.querySelector('[role="dialog"]') as HTMLElement | null;
    return {
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      dialog: panel ? panel.scrollWidth - panel.clientWidth : 0,
    };
  });
  expect(overflow.page).toBeLessThanOrEqual(0);
  expect(overflow.dialog).toBeLessThanOrEqual(0);

  await preparePreview(dialog);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    dialog.getByRole('button', { name: 'Télécharger' }).click(),
  ]);
  const bytes = await capture(download, `mobile-${download.suggestedFilename()}`);
  expect(bytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');
  expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThanOrEqual(1);
});
