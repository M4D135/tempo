import { afterEach, describe, expect, it, vi } from 'vitest';
import ExcelJS from 'exceljs';
import { deflateRawSync } from 'node:zlib';
import { checkWorkbookArchive, readExcelWorkbook, workbookPreview } from '@/server/services/excel-workbook';
import { buildSaugeWorkbook, type SaugeLeave } from '@/server/services/export-sauge-xlsx';
import { reconcileExcel, type ExcelMapping } from '@/server/domain/excel-reconciliation';

async function fileFor(workbook: ExcelJS.Workbook) {
  const buffer = await workbook.xlsx.writeBuffer();
  return new File([buffer as unknown as ArrayBuffer], 'synthetic.xlsx');
}

/** Une entrée ZIP autonome : teste le garde d’archive avant toute lecture XML. */
function archive({ name = 'xl/workbook.xml', content = Buffer.from('<test/>'), method = 8, flags = 0, expandedSize }: {
  name?: string; content?: Buffer; method?: number; flags?: number; expandedSize?: number;
} = {}) {
  const filename = Buffer.from(name);
  const payload = method === 0 ? content : deflateRawSync(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
  local.writeUInt32LE(payload.length, 18); local.writeUInt32LE(expandedSize ?? content.length, 22); local.writeUInt16LE(filename.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50); central.writeUInt16LE(flags, 8); central.writeUInt16LE(method, 10);
  central.writeUInt32LE(payload.length, 20); central.writeUInt32LE(expandedSize ?? content.length, 24); central.writeUInt16LE(filename.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + filename.length, 12); end.writeUInt32LE(local.length + filename.length + payload.length, 16);
  return Buffer.concat([local, filename, payload, central, filename, end]);
}

describe('lecture XLSX bornée sans exécution', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('lit les dates Excel, le texte riche et les couleurs ARGB ; ignore les feuilles cachées et les résultats de formule', async () => {
    const workbook = new ExcelJS.Workbook();
    const visible = workbook.addWorksheet('Planning');
    workbook.addWorksheet('Cachée', { state: 'hidden' }).addRow(['Donnée cachée']);
    visible.addRow(['Personne', new Date('2030-01-08T00:00:00Z'), 'Type']);
    visible.getCell('B1').numFmt = 'dd/mm/yyyy';
    visible.addRow([{ richText: [{ text: 'Alice ' }, { text: 'Équipe' }] }, { formula: 'WEBSERVICE("https://example.invalid")', result: 'Ne jamais utiliser ce résultat' }, '=texte littéral']);
    visible.getCell('C2').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFAa0011' } };
    const sheets = await readExcelWorkbook(await fileFor(workbook));
    expect(sheets).toHaveLength(1);
    expect(sheets[0].rows[0][1]).toMatchObject({ date: '2030-01-08', text: '2030-01-08' });
    expect(sheets[0].rows[1]).toEqual([
      { text: 'Alice Équipe' }, { text: '[Formule]', formula: true }, { text: '=texte littéral', color: 'AA0011' },
    ]);
    expect(workbookPreview(sheets)[0]).toMatchObject({ name: 'Planning', rowCount: 2, columnCount: 3, colors: ['AA0011'] });
  });

  it('lit les couleurs du thème du classeur, teinte comprise, et la palette indexée standard', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Planning');
    sheet.addRow(['Thème', 'Gris de week-end', 'Indexée']);
    sheet.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { theme: 4 } };
    // « Blanc, arrière-plan 1, plus sombre 15 % » : le gris des week-ends du planning SAUGE d'origine.
    sheet.getCell('B1').fill = { type: 'pattern', pattern: 'solid', fgColor: { theme: 0, tint: -0.1499984740745262 } as Partial<ExcelJS.Color> };
    sheet.getCell('C1').fill = { type: 'pattern', pattern: 'solid', fgColor: { indexed: 10 } as Partial<ExcelJS.Color> };
    const [read] = await readExcelWorkbook(await fileFor(workbook));
    // ExcelJS écrit le thème Office 2007 : accent 1 = 4F81BD.
    expect(read.rows[0].map((cell) => cell.color)).toEqual(['4F81BD', 'D9D9D9', 'FF0000']);
  });

  it('lit les fonds enregistrés et le signale quand les couleurs conditionnelles sont ignorées à la demande', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Planning');
    sheet.addRow(['Alice', 'ABS', '']);
    sheet.getCell('C1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF00B050' } };
    sheet.addConditionalFormatting({ ref: 'B1', rules: [{ type: 'expression', priority: 1, formulae: ['B1="ABS"'],
      style: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFAA0011' } } } }] });
    const [read] = await readExcelWorkbook(await fileFor(workbook), { conditionalFormatting: 'ignore' });
    expect(read.conditionalFormattingIgnored).toBe(true);
    expect(read.rows[0]).toEqual([{ text: 'Alice' }, { text: 'ABS' }, { text: '', color: '00B050' }]);
  });

  it('refuse une vraie règle de mise en forme conditionnelle du classeur', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Planning');
    sheet.addRow(['Alice', 'ABS']);
    sheet.addConditionalFormatting({ ref: 'B1', rules: [{ type: 'expression', priority: 1, formulae: ['B1="ABS"'],
      style: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFAA0011' } } } }] });
    await expect(readExcelWorkbook(await fileFor(workbook))).rejects.toThrow('couleurs conditionnelles');
  });

  it('refuse une cellule trop longue sans la tronquer silencieusement', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Planning').addRow(['a'.repeat(2049)]);
    await expect(readExcelWorkbook(await fileFor(workbook))).rejects.toThrow('2 048 caractères');
  });

  it.each(['UTC', 'Europe/Paris', 'America/Los_Angeles', 'Pacific/Kiritimati'])('préserve les mois et demi-journées SAUGE en %s', async (timezone) => {
    vi.stubEnv('TZ', timezone);
    const users = [{ id: 'alice', email: 'alice@example.invalid', firstName: 'Alice', lastName: 'Équipe', avatarColor: '#AA0011' }];
    const leaves: SaugeLeave[] = [
      { userId: 'alice', startDate: '2030-01-07', endDate: '2030-01-07', startPart: 'AFTERNOON', endPart: 'AFTERNOON' },
      { userId: 'alice', startDate: '2030-01-08', endDate: '2030-01-09', startPart: 'AFTERNOON', endPart: 'MORNING' },
      { userId: 'alice', startDate: '2030-01-12', endDate: '2030-01-12', startPart: 'MORNING', endPart: 'MORNING' },
    ];
    const workbook = await buildSaugeWorkbook({ year: 2030, users, leaves });
    const sheets = await readExcelWorkbook(await fileFor(workbook));
    expect(sheets[0].rows.flatMap((row) => row[0]?.date ? [row[0].date] : [])).toEqual(
      Array.from({ length: 12 }, (_, index) => `2030-${String(index + 1).padStart(2, '0')}-01`),
    );
    const mapping: ExcelMapping = { sheet: 0, format: 'sauge', headerRow: 3, personColumn: 1, startColumn: 2, endColumn: 3,
      startPartColumn: 0, endPartColumn: 0, firstDateColumn: 2, absenceMarkers: 'ABS', absenceColors: ['AA0011'],
      from: '2030-01-01', to: '2030-01-31', includeWeekends: true };
    expect(reconcileExcel(sheets[0], mapping, users, leaves)).toMatchObject({
      people: 1, comparedHalves: 62, matchingHalves: 4, excelOnly: 0, tempoOnly: 0, differences: [], issues: [],
    });
  });

  it.each(['legacy.xls', 'macro.xlsm', 'payload.zip'])('refuse le fichier %s avant décompression', async (name) => {
    await expect(readExcelWorkbook(new File([archive()], name))).rejects.toMatchObject({ code: 'excel_invalid', status: 422 });
  });

  it('refuse une archive invalide, tronquée, vide ou dépassant 5 Mo', async () => {
    for (const bytes of [Buffer.from('not a zip'), archive().subarray(0, 30), Buffer.alloc(0), Buffer.alloc(5 * 1024 * 1024 + 1)]) {
      await expect(readExcelWorkbook(new File([bytes], 'synthetic.xlsx'))).rejects.toMatchObject({ code: 'excel_invalid' });
    }
  });

  it.each([{ name: 'xl/vbaProject.bin' }, { name: 'xl/externalLinks/externalLink1.xml' }, { flags: 1 }, { method: 99 }, { expandedSize: 99 }])('refuse macros, liens externes, chiffrement, méthode ou tailles incohérentes (%j)', (options) => {
    expect(() => checkWorkbookArchive(archive(options))).toThrow();
  });

  it('refuse ZIP multidisque et table trop longue', () => {
    for (const mutation of ['disk', 'entries']) {
      const bytes = archive();
      bytes.writeUInt16LE(mutation === 'disk' ? 1 : 1501, bytes.length - 22 + (mutation === 'disk' ? 4 : 10));
      expect(() => checkWorkbookArchive(bytes)).toThrow();
    }
  });

  it.each([
    '<row r="2501"/>', '<row r="&#50;501"/>',
    '<row r="1"><c r="DY1"/></row>', '<row r="1"><c r="A2501"/></row>',
    '<cols><col min="1" max="&#49;00000"/></cols>',
    '<mergeCells><mergeCell ref="A1:XFD1048576"/></mergeCells>',
    '<mergeCells><mergeCell ref="A1:DX1000"/></mergeCells>',
    '<!DOCTYPE worksheet [<!ENTITY custom "1">]><row r="&custom;"/>',
  ])('borne les références XML avant construction des cellules : %s', (xml) => {
    for (const name of ['xl/worksheets/sheet1.xml', 'xl/worksheets/../worksheets/sheet1.xml']) {
      expect(() => checkWorkbookArchive(archive({ name, content: Buffer.from(`<worksheet>${xml}</worksheet>`) }))).toThrow();
    }
  });

  it('mesure la décompression réelle et bloque une bombe ZIP dont la taille déclarée ment', () => {
    const bytes = archive({ content: Buffer.alloc(31 * 1024 * 1024, 'a'), expandedSize: 1 });
    expect(bytes.length).toBeLessThan(50_000);
    expect(() => checkWorkbookArchive(bytes)).toThrow();
  });

  it('refuse plus de douze feuilles', async () => {
    const workbook = new ExcelJS.Workbook();
    for (let index = 0; index < 13; index++) workbook.addWorksheet(String(index)).addRow(['test']);
    await expect(readExcelWorkbook(await fileFor(workbook))).rejects.toThrow('12 feuilles');
  });

  it.each([[2501, 1, '2 500'], [1, 129, '128'], [2000, 76, '150 000']] as const)('borne le tableau sparse %dx%d', async (rows, columns, message) => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Planning').getCell(rows, columns).value = 'borne';
    await expect(readExcelWorkbook(await fileFor(workbook))).rejects.toThrow(message);
  });
});
