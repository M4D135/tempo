import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import ExcelJS from 'exceljs';

import { readExcelWorkbook } from '@/server/services/excel-workbook';
import {
  userImportRowsFromSheets,
  parseUserImportTable,
} from '@/server/services/user-import';
import { GET } from '@/app/(app)/admin/import-utilisateurs/modele/route';
import { previewUserImportAction } from '@/app/(app)/admin/import-utilisateurs/import-actions';
import { AuthError } from '@/server/auth';
import type { ImportRow, ParsedUserImport } from '@/server/services/user-import';

const mocks = vi.hoisted(() => ({
  requireAllPermissions: vi.fn(),
  previewUserImport: vi.fn(),
}));

vi.mock('@/server/acl/engine', () => ({
  requireAllPermissions: mocks.requireAllPermissions,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/server/services/transactions', () => ({ withSerializable: vi.fn() }));
vi.mock('@/server/services/user-import', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/services/user-import')>();
  return { ...actual, previewUserImport: mocks.previewUserImport };
});
vi.mock('@/server/db', () => ({ db: {} }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAllPermissions.mockResolvedValue({ id: 'admin-1', organizationId: 'org-1' });
  mocks.previewUserImport.mockImplementation(
    async (parsed: ParsedUserImport, filename: string, fileHash: string) => ({
      ...parsed,
      filename,
      fileHash,
      alreadyApplied: false,
      toCreate: parsed.candidates.length,
      existing: 0,
      unknownTeams: 0,
      summary: 'ok',
    }),
  );
});

async function fileFor(workbook: ExcelJS.Workbook, name = 'liste.xlsx'): Promise<File> {
  const buffer = await workbook.xlsx.writeBuffer();
  return new File([buffer as unknown as ArrayBuffer], name);
}

async function rowsOf(workbook: ExcelJS.Workbook): Promise<ImportRow[]> {
  return userImportRowsFromSheets(
    await readExcelWorkbook(await fileFor(workbook), { valuesOnly: true }),
  );
}

function sha256Hex(data: ArrayBuffer): string {
  return createHash('sha256').update(new Uint8Array(data)).digest('hex');
}

// ---------------------------------------------------------------------------
// A. Chaîne complète, classeur aux titres du modèle
// ---------------------------------------------------------------------------
describe('A. Chaîne complète — classeur aux titres du modèle', () => {
  it('importe trois personnes avec les rôles attendus et les e-mails en minuscules', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Utilisateurs');
    sheet.getRow(1).values = ['Email', 'Prénom', 'Nom', 'Équipe', 'Manager', 'Rôle'];
    sheet.getRow(2).values = ['Jeanne.Martin@Exemple.fr', 'Jeanne', 'Martin', 'Ventes', '', ''];
    sheet.getRow(3).values = ['paul.petit@exemple.fr', 'Paul', 'Petit', '', '', 'Administrateur'];
    sheet.getRow(4).values = ['luc.bernard@exemple.fr', 'Luc', 'Bernard', 'Marketing', '', 'Responsable'];

    const rows = await rowsOf(workbook);
    const parsed = parseUserImportTable(rows);

    expect(parsed.totalRows).toBe(3);
    expect(parsed.issues).toHaveLength(0);
    expect(parsed.candidates).toHaveLength(3);

    expect(parsed.candidates[0]).toMatchObject({
      row: 2,
      email: 'jeanne.martin@exemple.fr',
      firstName: 'Jeanne',
      lastName: 'Martin',
      teamName: 'Ventes',
      managerEmail: null,
      role: 'EMPLOYEE',
    });
    expect(parsed.candidates[1]).toMatchObject({
      row: 3,
      email: 'paul.petit@exemple.fr',
      firstName: 'Paul',
      lastName: 'Petit',
      teamName: null,
      managerEmail: null,
      role: 'ADMIN',
    });
    expect(parsed.candidates[2]).toMatchObject({
      row: 4,
      email: 'luc.bernard@exemple.fr',
      firstName: 'Luc',
      lastName: 'Bernard',
      teamName: 'Marketing',
      managerEmail: null,
      role: 'MANAGER',
    });
  });
});

// ---------------------------------------------------------------------------
// B. Titre « Liste du personnel », titres en ligne 4
// ---------------------------------------------------------------------------
describe('B. Titre « Liste du personnel », titres en ligne 4', () => {
  it('détecte les titres en ligne 4 et signale l’e-mail invalide en ligne 6', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Feuille1');
    sheet.getCell('A1').value = 'Liste du personnel';
    sheet.getCell('A2').value = 'Export du 26/11/2026';
    // ligne 3 vide
    sheet.getRow(4).values = ['Adresse e-mail', 'Prénom', 'Nom de famille'];
    sheet.getRow(5).values = ['marie.dupont@exemple.fr', 'Marie', 'Dupont'];
    sheet.getRow(6).values = ['pas-un-email', 'Pierre', 'Durand'];

    const rows = await rowsOf(workbook);
    const parsed = parseUserImportTable(rows);

    expect(parsed.candidates).toHaveLength(1);
    expect(parsed.candidates[0]).toMatchObject({
      row: 5,
      email: 'marie.dupont@exemple.fr',
      firstName: 'Marie',
      lastName: 'Dupont',
    });
    expect(parsed.issues).toHaveLength(1);
    expect(parsed.issues[0]).toMatchObject({
      code: 'invalid_email',
      row: 6,
    });
  });
});

// ---------------------------------------------------------------------------
// C. Cellules particulières : lien, texte enrichi, formule
// ---------------------------------------------------------------------------
describe('C. Cellules particulières — lien, texte enrichi, formule', () => {
  it('lit le lien hypertexte, le texte enrichi et la formule avec résultat enregistré', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Feuille1');
    sheet.getRow(1).values = ['Email', 'Prénom', 'Nom'];
    // ligne 2 : e-mail en lien hypertexte
    sheet.getCell('A2').value = {
      text: 'jeanne.martin@exemple.fr',
      hyperlink: 'mailto:jeanne.martin@exemple.fr',
    };
    sheet.getCell('B2').value = 'Jeanne';
    // ligne 2 : nom en texte enrichi
    sheet.getCell('C2').value = { richText: [{ text: 'Dupont-' }, { text: 'Moreau' }] };
    // ligne 3 : e-mail par formule avec résultat enregistré
    sheet.getCell('A3').value = { formula: 'LOWER(A9)', result: 'paul.petit@exemple.fr' };
    sheet.getCell('B3').value = 'Paul';
    sheet.getCell('C3').value = 'Petit';
    // ligne 4 : formule SANS résultat dans la colonne e-mail
    sheet.getCell('A4').value = { formula: 'LOWER(A9)' };
    sheet.getCell('B4').value = 'Luc';
    sheet.getCell('C4').value = 'Bernard';

    const rows = await rowsOf(workbook);
    const parsed = parseUserImportTable(rows);

    // candidat ligne 2 : lien + texte enrichi
    expect(parsed.candidates[0]).toMatchObject({
      row: 2,
      email: 'jeanne.martin@exemple.fr',
      firstName: 'Jeanne',
      lastName: 'Dupont-Moreau',
    });
    // candidat ligne 3 : formule avec résultat
    expect(parsed.candidates[1]).toMatchObject({
      row: 3,
      email: 'paul.petit@exemple.fr',
      firstName: 'Paul',
      lastName: 'Petit',
    });
    // ligne 4 : formule sans résultat → e-mail vide → invalid_email
    expect(parsed.issues).toHaveLength(1);
    expect(parsed.issues[0]).toMatchObject({
      code: 'invalid_email',
      row: 4,
    });
  });
});

// ---------------------------------------------------------------------------
// D. Choix de la feuille
// ---------------------------------------------------------------------------
describe('D. Choix de la feuille — titres dans la bonne feuille', () => {
  it('lit la feuille « Personnes » et ignore la feuille cachée portant les titres', async () => {
    const workbook = new ExcelJS.Workbook();
    // Feuille cachée avec les titres (ne doit pas être lue)
    const hidden = workbook.addWorksheet('Ancienne', { state: 'hidden' });
    hidden.getRow(1).values = ['Email', 'Prénom', 'Nom'];
    hidden.getRow(2).values = ['cache@exemple.fr', 'Cache', 'Hidden'];
    // Feuille 1 « Lisez-moi » sans titres
    const lisez = workbook.addWorksheet('Lisez-moi');
    lisez.getCell('A1').value = 'Bienvenue';
    lisez.getCell('A2').value = 'Merci de lire';
    // Feuille 2 « Personnes » avec les titres
    const personnes = workbook.addWorksheet('Personnes');
    personnes.getRow(1).values = ['Email', 'Prénom', 'Nom'];
    personnes.getRow(2).values = ['alice@exemple.fr', 'Alice', 'Durand'];
    personnes.getRow(3).values = ['bob@exemple.fr', 'Bob', 'Martin'];

    const rows = await rowsOf(workbook);
    const parsed = parseUserImportTable(rows);

    expect(parsed.candidates).toHaveLength(2);
    expect(parsed.candidates[0]).toMatchObject({
      row: 2,
      email: 'alice@exemple.fr',
      firstName: 'Alice',
      lastName: 'Durand',
    });
    expect(parsed.candidates[1]).toMatchObject({
      row: 3,
      email: 'bob@exemple.fr',
      firstName: 'Bob',
      lastName: 'Martin',
    });
    // Le candidat caché ne doit pas apparaître
    expect(parsed.candidates.find((c) => c.email === 'cache@exemple.fr')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// E. Aucune feuille ne porte les titres
// ---------------------------------------------------------------------------
describe('E. Aucune feuille ne porte les titres', () => {
  it('retourne missing_column avec le message exact et la ligne de la première ligne non vide', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Feuille1');
    sheet.getCell('A1').value = 'Bienvenue';
    sheet.getCell('A2').value = 'Merci';

    const rows = await rowsOf(workbook);
    const parsed = parseUserImportTable(rows);

    expect(parsed.issues).toHaveLength(1);
    expect(parsed.issues[0]).toMatchObject({
      row: 1,
      severity: 'error',
      code: 'missing_column',
      message: 'Colonnes requises : email, prénom, nom.',
    });
    expect(parsed.candidates).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// F. Doublon, prénom vide, ligne vide ignorée
// ---------------------------------------------------------------------------
describe('F. Doublon, prénom vide, ligne vide ignorée', () => {
  it('signale le doublon en ligne 5, le prénom vide, et ignore la ligne entièrement vide', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Feuille1');
    sheet.getRow(1).values = ['Email', 'Prénom', 'Nom'];
    sheet.getRow(2).values = ['jeanne@exemple.fr', 'Jeanne', 'Martin'];
    sheet.getRow(3).values = ['Paul.Petit@Exemple.fr', 'Paul', 'Petit'];
    // ligne 4 entièrement vide
    // ligne 5 : doublon (casse différente)
    sheet.getRow(5).values = ['paul.petit@exemple.fr', 'Paul', 'Petit'];
    // ligne 6 : prénom vide
    sheet.getRow(6).values = ['luc@exemple.fr', '', 'Bernard'];

    const rows = await rowsOf(workbook);
    const parsed = parseUserImportTable(rows);

    // La première occurrence (ligne 3) est retenue ; le doublon et le prénom vide sont des problèmes.
    expect(parsed.candidates).toHaveLength(2);
    expect(parsed.candidates[0]).toMatchObject({ row: 2, email: 'jeanne@exemple.fr' });
    expect(parsed.candidates[1]).toMatchObject({ row: 3, email: 'paul.petit@exemple.fr' });

    // problèmes : doublon ligne 5, missing_name ligne 6
    expect(parsed.issues).toHaveLength(2);
    expect(parsed.issues.find((i) => i.code === 'duplicate')).toMatchObject({ row: 5 });
    expect(parsed.issues.find((i) => i.code === 'missing_name')).toMatchObject({ row: 6 });
  });
});

// ---------------------------------------------------------------------------
// G. Valeurs seules : couleur de thème + mise en forme conditionnelle
// ---------------------------------------------------------------------------
describe('G. Valeurs seules — tolérance des couleurs de thème et conditionnelles', () => {
  it('lit en valuesOnly avec chaque cellule n’ayant que la clé text, et refuse en mode par défaut', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Feuille1');
    sheet.getRow(1).values = ['Email', 'Prénom', 'Nom'];
    sheet.getRow(2).values = ['jeanne@exemple.fr', 'Jeanne', 'Martin'];
    // couleur de thème sur A2
    sheet.getCell('A2').fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { theme: 4 },
    };
    // mise en forme conditionnelle sur A2:A3
    sheet.addConditionalFormatting({
      ref: 'A2:A3',
      rules: [
        {
          type: 'expression',
          priority: 1,
          formulae: ['A2="x"'],
          style: {
            fill: {
              type: 'pattern',
              pattern: 'solid',
              bgColor: { argb: 'FFFF0000' },
            },
          },
        },
      ],
    });

    // valuesOnly: true → succès, chaque cellule n'a que `text`
    const file = await fileFor(workbook);
    const sheets = await readExcelWorkbook(file, { valuesOnly: true });
    expect(sheets).toHaveLength(1);
    const sheetData = sheets[0];
    expect(sheetData.name).toBe('Feuille1');
    // Vérifier que chaque cellule n'a que la clé text
    for (const row of sheetData.rows) {
      for (const cell of row) {
        const keys = Object.keys(cell);
        expect(keys).toEqual(['text']);
      }
    }

    // mode par défaut → refus avec « couleurs de thème » OU « couleurs conditionnelles »
    const file2 = await fileFor(workbook);
    await expect(readExcelWorkbook(file2)).rejects.toThrow(/couleurs de thème|couleurs conditionnelles/);
  });
});

// ---------------------------------------------------------------------------
// H. Bornes en valeurs seules
// ---------------------------------------------------------------------------
describe('H. Bornes en valeurs seules', () => {
  it('rejette un classeur de 2 501 lignes dès le contrôle de l’archive', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Feuille1');
    sheet.getRow(1).values = ['Email', 'Prénom', 'Nom'];
    for (let i = 2; i <= 2501; i++) {
      sheet.getRow(i).values = [`user${i}@exemple.fr`, `Prénom${i}`, `Nom${i}`];
    }

    const file = await fileFor(workbook);
    await expect(readExcelWorkbook(file, { valuesOnly: true })).rejects.toThrow(
      'Une feuille dépasse 2 500 lignes',
    );
  });

  it('rejette un fichier .xls avec le message approprié', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Feuille1');
    sheet.getRow(1).values = ['Email', 'Prénom', 'Nom'];
    const file = await fileFor(workbook, 'liste.xls');
    await expect(readExcelWorkbook(file, { valuesOnly: true })).rejects.toThrow(
      /Choisissez un fichier \.xlsx de 5 Mo maximum/,
    );
  });
});

// ---------------------------------------------------------------------------
// I. Modèle téléchargeable
// ---------------------------------------------------------------------------
describe('I. Modèle téléchargeable', () => {
  it('rend 200 avec les trois en-têtes et le contenu attendu', async () => {
    const req = new Request('http://localhost/admin/import-utilisateurs/modele');
    const ctx = { params: Promise.resolve({}) };
    const response = await GET(req, ctx);

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(response.headers.get('Content-Disposition')).toContain('attachment');
    expect(response.headers.get('Content-Disposition')).toContain('modele-import-utilisateurs.xlsx');
    expect(response.headers.get('Cache-Control')).toBe('no-store');

    expect(mocks.requireAllPermissions).toHaveBeenCalledWith(['user.manage', 'role.manage']);

    // Relire le classeur
    const arrayBuffer = await response.arrayBuffer();
    const file = new File([arrayBuffer], 'modele.xlsx');
    const sheets = await readExcelWorkbook(file, { valuesOnly: true });

    expect(sheets).toHaveLength(2);
    expect(sheets[0].name).toBe('Utilisateurs');
    expect(sheets[1].name).toBe('Aide');

    // Ligne 1 de « Utilisateurs » = les six titres
    expect(sheets[0].rows[0]).toHaveLength(6);
    expect(sheets[0].rows[0].map((c) => c.text)).toEqual([
      'Email',
      'Prénom',
      'Nom',
      'Équipe',
      'Manager',
      'Rôle',
    ]);

    // Chaîne complète : parseUserImportTable(userImportRowsFromSheets(...)) → 0 candidat, totalRows 0, aucun missing_column
    const rows = userImportRowsFromSheets(sheets);
    const parsed = parseUserImportTable(rows);
    expect(parsed.candidates).toHaveLength(0);
    expect(parsed.totalRows).toBe(0);
    expect(parsed.issues.find((i) => i.code === 'missing_column')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// J. Modèle refusé
// ---------------------------------------------------------------------------
describe('J. Modèle refusé', () => {
  it('retourne 403 et un corps qui n’est pas un classeur', async () => {
    mocks.requireAllPermissions.mockRejectedValue(
      new AuthError(403, 'Accès refusé — permissions insuffisantes.'),
    );

    const req = new Request('http://localhost/admin/import-utilisateurs/modele');
    const ctx = { params: Promise.resolve({}) };
    const response = await GET(req, ctx);

    expect(response.status).toBe(403);
    const contentType = response.headers.get('Content-Type') ?? '';
    expect(contentType).not.toContain('spreadsheetml');
  });
});

// ---------------------------------------------------------------------------
// K. Action, .xlsx valide
// ---------------------------------------------------------------------------
describe('K. Action — .xlsx valide', () => {
  it('rend { ok: true, kind: "preview" } avec les candidats, le nom et le SHA-256', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Feuille1');
    sheet.getRow(1).values = ['Email', 'Prénom', 'Nom'];
    sheet.getRow(2).values = ['jeanne@exemple.fr', 'Jeanne', 'Martin'];

    const file = await fileFor(workbook, 'liste.xlsx');
    const form = new FormData();
    form.set('file', file);

    const result = await previewUserImportAction(form);

    expect(result).toMatchObject({ ok: true, kind: 'preview' });
    expect(mocks.previewUserImport).toHaveBeenCalledTimes(1);

    const callArgs = mocks.previewUserImport.mock.calls[0] as [
      { candidates: Array<{ email: string; firstName: string; lastName: string }> },
      string,
      string,
    ];
    const [parsed, filename, fileHash] = callArgs;
    expect(parsed.candidates).toHaveLength(1);
    expect(parsed.candidates[0]).toMatchObject({
      email: 'jeanne@exemple.fr',
      firstName: 'Jeanne',
      lastName: 'Martin',
    });
    expect(filename).toBe('liste.xlsx');

    // Vérifier le SHA-256
    const buffer = await file.arrayBuffer();
    const expectedHash = sha256Hex(buffer);
    expect(fileHash).toBe(expectedHash);
  });
});

// ---------------------------------------------------------------------------
// L. Action, refus
// ---------------------------------------------------------------------------
describe('L. Action — refus', () => {
  it('refuse .xls avec un message contenant « Classeur Excel (.xlsx) »', async () => {
    const file = new File([Buffer.from('fake')], 'liste.xls');
    const form = new FormData();
    form.set('file', file);

    const result = await previewUserImportAction(form);
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toContain('Classeur Excel (.xlsx)');
    expect(mocks.previewUserImport).not.toHaveBeenCalled();
  });

  it('refuse .pdf avec le message exact', async () => {
    const file = new File([Buffer.from('fake')], 'liste.pdf');
    const form = new FormData();
    form.set('file', file);

    const result = await previewUserImportAction(form);
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toBe(
      'Format non pris en charge : choisissez un classeur Excel (.xlsx).',
    );
    expect(mocks.previewUserImport).not.toHaveBeenCalled();
  });

  it('refuse un classeur dont l’unique feuille est cachée', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Hidden', { state: 'hidden' });
    const file = await fileFor(workbook, 'liste.xlsx');
    const form = new FormData();
    form.set('file', file);

    const result = await previewUserImportAction(form);
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toBe(
      'Le classeur ne contient aucune feuille visible.',
    );
    expect(mocks.previewUserImport).not.toHaveBeenCalled();
  });

  it('refuse des octets quelconques nommés .xlsx sans exception', async () => {
    const file = new File([Buffer.from('not a real xlsx')], 'liste.xlsx');
    const form = new FormData();
    form.set('file', file);

    const result = await previewUserImportAction(form);
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toBeTruthy();
    expect(mocks.previewUserImport).not.toHaveBeenCalled();
  });

  it('accepte un CSV avec un candidat', async () => {
    const csvContent = 'email;prénom;nom\nluc@exemple.fr;Luc;Bernard';
    const file = new File([Buffer.from(csvContent)], 'liste.csv');
    const form = new FormData();
    form.set('file', file);

    const result = await previewUserImportAction(form);
    expect(result).toMatchObject({ ok: true });
    expect(mocks.previewUserImport).toHaveBeenCalledTimes(1);

    const callArgs = mocks.previewUserImport.mock.calls[0] as [
      { candidates: Array<{ email: string; firstName: string; lastName: string }> },
      string,
      string,
    ];
    const [parsed] = callArgs;
    expect(parsed.candidates).toHaveLength(1);
    expect(parsed.candidates[0]).toMatchObject({
      email: 'luc@exemple.fr',
      firstName: 'Luc',
      lastName: 'Bernard',
    });
  });
});
