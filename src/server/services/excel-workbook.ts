import ExcelJS from 'exceljs';
import { inflateRawSync } from 'node:zlib';
import type { ExcelCell, ExcelSheet } from '@/server/domain/excel-reconciliation';
import { parseThemePalette, resolveExcelColor, type ExcelColorReference } from '@/server/domain/excel-colors';
import { DomainError } from './errors';
import { fromOrdinal } from '@/lib/dates';
import { SaxesParser } from 'saxes';

const MAX_FILE = 5 * 1024 * 1024;
const MAX_EXPANDED = 30 * 1024 * 1024;
const invalid = (message: string) => new DomainError('excel_invalid', message, 422);

/** Deux lectures du même classeur, avec les mêmes bornes de sécurité :
 *  - planning (défaut) : les couleurs désignent des absences. Une couleur est
 *    lue telle qu'Excel l'affiche (ARGB, thème du classeur avec sa teinte, ou
 *    palette indexée standard) ; une couleur qui ne se résout pas sans deviner
 *    fait refuser le classeur. Une mise en forme conditionnelle est refusée,
 *    sauf `conditionalFormatting: 'ignore'` : seuls les fonds enregistrés
 *    comptent alors, et la feuille le signale. Une formule est signalée sans
 *    être interprétée ;
 *  - valeurs seules (`valuesOnly`, liste de personnes) : seul le texte compte.
 *    Couleurs et mise en forme sont ignorées, et une cellule calculée rend la
 *    valeur ENREGISTRÉE par Excel — aucune formule n'est jamais exécutée ici. */
export type WorkbookReadOptions = { valuesOnly?: boolean; conditionalFormatting?: 'refuse' | 'ignore' };

/** Ce que le contrôle de l'archive a appris du classeur. */
export type WorkbookArchiveFacts = { customIndexedPalette: boolean };

/** Valeur enregistrée d'une cellule calculée, en texte ; vide si elle porte une erreur. */
function storedFormulaResult(cell: ExcelJS.Cell): string {
  const result = cell.result as unknown;
  if (result === null || result === undefined) return '';
  if (result instanceof Date) return Number.isFinite(result.getTime()) ? fromOrdinal(Math.floor(result.getTime() / 86_400_000)) : '';
  if (typeof result === 'object') return '';
  return String(result);
}

function checkWorksheetXml(bytes: Buffer, budget: { cells: number; mergedCells: number; customIndexedPalette: boolean }, options: WorkbookReadOptions): void {
  const parser = new SaxesParser({ xmlns: false });
  const boundedRow = (value: string | undefined) => {
    if (!value || !/^[1-9]\d{0,3}$/.test(value) || Number(value) > 2500) throw invalid('Une feuille dépasse 2 500 lignes ou contient une référence invalide.');
  };
  const boundedReference = (value: string | undefined) => {
    const reference = /^([A-Z]{1,3})([1-9]\d*)$/.exec(value ?? '');
    if (!reference) throw invalid('Le classeur contient une référence de cellule invalide.');
    boundedRow(reference[2]);
    const column = [...reference[1]].reduce((result, char) => result * 26 + char.charCodeAt(0) - 64, 0);
    if (column > 128) throw invalid(options.valuesOnly ? 'Une feuille dépasse 128 colonnes. Gardez uniquement les colonnes utiles.' : 'Une feuille dépasse 128 colonnes. Réduisez-la à la période utile.');
    return { column, row: Number(reference[2]) };
  };
  parser.on('doctype', () => { throw invalid('Les déclarations XML externes ne sont pas acceptées.'); });
  parser.on('error', () => { throw invalid('Le contenu XML du classeur est invalide.'); });
  parser.on('opentag', (tag) => {
    const name = tag.name.split(':').at(-1);
    if (name === 'row') boundedRow(tag.attributes.r);
    if (name === 'c') {
      if (++budget.cells > 150_000) throw invalid('Le classeur dépasse 150 000 cellules.');
      boundedReference(tag.attributes.r);
    }
    if (name === 'col') {
      for (const key of ['min', 'max']) {
        const value = tag.attributes[key];
        if (!value || !/^[1-9]\d{0,2}$/.test(value) || Number(value) > 128) throw invalid('Une feuille dépasse 128 colonnes de mise en forme.');
      }
    }
    if (name === 'mergeCell') {
      const range = (tag.attributes.ref ?? '').split(':');
      if (range.length > 2) throw invalid('Plage de cellules fusionnées invalide.');
      const from = boundedReference(range[0]), to = boundedReference(range[1] ?? range[0]);
      const area = (Math.abs(to.column - from.column) + 1) * (Math.abs(to.row - from.row) + 1);
      budget.mergedCells += area;
      if (area > 4096 || budget.mergedCells > 150_000) throw invalid(options.valuesOnly ? 'Le classeur contient des fusions de cellules trop étendues. Défusionnez-les, puis réessayez.' : 'Le classeur contient des fusions de cellules trop étendues. Réduisez-les avant comparaison.');
    }
    if (name === 'conditionalFormatting' && !options.valuesOnly && options.conditionalFormatting !== 'ignore') throw invalid('Cette feuille utilise des couleurs conditionnelles. Préparez une copie avec des codes d’absence explicites et sans mise en forme conditionnelle.');
    // Palette indexée redéfinie par le classeur : ses index ne désignent plus
    // les couleurs standard, ils ne seront donc pas résolus.
    if (name === 'indexedColors') budget.customIndexedPalette = true;
  });
  parser.write(bytes.toString('utf8')).close();
}

/** Checks the actual expanded ZIP bytes before handing the workbook to ExcelJS. */
export function checkWorkbookArchive(buffer: Buffer, options: WorkbookReadOptions = {}): WorkbookArchiveFacts {
  if (buffer.length > MAX_FILE) throw invalid('Le classeur dépasse 5 Mo. Gardez uniquement les feuilles utiles.');
  if (buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) throw invalid('Choisissez un classeur Excel .xlsx non chiffré.');
  let end = -1;
  for (let at = buffer.length - 22; at >= Math.max(0, buffer.length - 65557); at--) {
    if (buffer.readUInt32LE(at) === 0x06054b50 && at + 22 + buffer.readUInt16LE(at + 20) === buffer.length) { end = at; break; }
  }
  if (end < 0 || buffer.readUInt16LE(end + 4) || buffer.readUInt16LE(end + 6)) throw invalid('Archive Excel non prise en charge.');
  const count = buffer.readUInt16LE(end + 10);
  const directorySize = buffer.readUInt32LE(end + 12);
  let offset = buffer.readUInt32LE(end + 16);
  if (!count || count > 1500 || offset + directorySize !== end) throw invalid('Le classeur contient trop d’éléments ou une archive invalide.');
  let total = 0;
  const cellBudget = { cells: 0, mergedCells: 0, customIndexedPalette: false };
  for (let entry = 0; entry < count; entry++) {
    if (offset + 46 > end || buffer.readUInt32LE(offset) !== 0x02014b50) throw invalid('Archive Excel invalide.');
    const flags = buffer.readUInt16LE(offset + 8), method = buffer.readUInt16LE(offset + 10);
    const compressed = buffer.readUInt32LE(offset + 20), expanded = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28), extraLength = buffer.readUInt16LE(offset + 30), commentLength = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const segments: string[] = [];
    for (const segment of name.split('/')) {
      if (segment === '..') segments.pop();
      else if (segment && segment !== '.') segments.push(segment);
    }
    const canonicalName = segments.join('/');
    if (flags & 1 || ![0, 8].includes(method) || /vbaProject|externalLinks/i.test(name)) throw invalid('Les classeurs chiffrés, avec macros ou liens externes ne sont pas pris en charge.');
    if (local + 30 > offset || buffer.readUInt32LE(local) !== 0x04034b50) throw invalid('Archive Excel invalide.');
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    if (start + compressed > offset || expanded > MAX_EXPANDED - total) throw invalid('Le classeur décompressé est trop volumineux. Réduisez son contenu.');
    const data = buffer.subarray(start, start + compressed);
    let uncompressed: Buffer;
    try { uncompressed = method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.max(1, MAX_EXPANDED - total) }); }
    catch { throw invalid('Le classeur est invalide ou trop volumineux après décompression.'); }
    const actual = uncompressed.length;
    if (actual !== expanded || actual > MAX_EXPANDED - total) throw invalid('Archive Excel invalide ou trop volumineuse.');
    total += actual;
    // Validate XML content even when ZIP name metadata or path normalization
    // changes which archive member ExcelJS considers a worksheet.
    if (/\.xml$/i.test(canonicalName) || /^\s*</u.test(uncompressed.subarray(0, 128).toString('utf8'))) checkWorksheetXml(uncompressed, cellBudget, options);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  if (offset !== end) throw invalid('Archive Excel invalide.');
  return { customIndexedPalette: cellBudget.customIndexedPalette };
}

export async function readExcelWorkbook(file: File, options: WorkbookReadOptions = {}): Promise<ExcelSheet[]> {
  const valuesOnly = options.valuesOnly === true;
  if (!file.name.toLowerCase().endsWith('.xlsx') || !file.size || file.size > MAX_FILE) throw invalid('Choisissez un fichier .xlsx de 5 Mo maximum.');
  const buffer = Buffer.from(await file.arrayBuffer());
  const facts = checkWorkbookArchive(buffer, options);
  const workbook = new ExcelJS.Workbook();
  // Merges are display information. Expanding a hostile A1:XFD1048576 merge
  // would allocate millions of cells before the post-load size checks.
  try { await workbook.xlsx.load(buffer as unknown as Parameters<typeof workbook.xlsx.load>[0], { ignoreNodes: ['mergeCells'] }); }
  catch { throw invalid('Impossible de lire ce classeur. Enregistrez une copie au format .xlsx.'); }
  if (workbook.worksheets.length > 12) throw invalid('Gardez au maximum 12 feuilles dans le classeur.');
  // ExcelJS garde le XML du thème lu (xl/theme/theme1.xml) sans l'exposer
  // dans ses types : il sert à afficher les couleurs « de thème » comme Excel.
  const themeXml = (workbook as unknown as { _themes?: Record<string, unknown> })._themes?.theme1;
  const colorContext = {
    theme: !valuesOnly && typeof themeXml === 'string' ? parseThemePalette(themeXml) : null,
    customIndexedPalette: facts.customIndexedPalette,
  };
  let cellCount = 0;
  return workbook.worksheets.filter((sheet) => sheet.state === 'visible').map((sheet) => {
    const conditional = !!(sheet as ExcelJS.Worksheet & { conditionalFormattings?: unknown[] }).conditionalFormattings?.length;
    if (!valuesOnly && conditional && options.conditionalFormatting !== 'ignore') throw invalid('Cette feuille utilise des couleurs conditionnelles. Préparez une copie avec des codes d’absence explicites et sans mise en forme conditionnelle.');
    const rowCount = sheet.rowCount, columnCount = sheet.columnCount;
    if (rowCount > 2500 || columnCount > 128) throw invalid(valuesOnly ? 'Une feuille dépasse 2 500 lignes ou 128 colonnes. Gardez uniquement la liste utile.' : 'Une feuille dépasse 2 500 lignes ou 128 colonnes. Réduisez-la à la période utile.');
    if (cellCount + rowCount * columnCount > 150_000) throw invalid(valuesOnly ? 'Le classeur dépasse 150 000 cellules. Gardez uniquement la liste utile.' : 'Le classeur dépasse 150 000 cellules. Gardez uniquement le planning utile.');
    const rows: ExcelCell[][] = [];
    sheet.eachRow({ includeEmpty: true }, (row) => {
      const cells: ExcelCell[] = [];
      for (let col = 1; col <= columnCount; col++) {
        if (++cellCount > 150_000) throw invalid(valuesOnly ? 'Le classeur dépasse 150 000 cellules. Gardez uniquement la liste utile.' : 'Le classeur dépasse 150 000 cellules. Gardez uniquement le planning utile.');
        const cell = row.getCell(col);
        const formula = cell.type === ExcelJS.ValueType.Formula;
        const value = cell.value;
        const date = value instanceof Date && Number.isFinite(value.getTime()) ? fromOrdinal(Math.floor(value.getTime() / 86_400_000)) : undefined;
        const text = formula ? (valuesOnly ? storedFormulaResult(cell) : '[Formule]') : date ?? cell.text;
        if (text.length > 2048) throw invalid(valuesOnly ? 'Une cellule dépasse 2 048 caractères. Gardez seulement les données utiles.' : 'Une cellule dépasse 2 048 caractères. Gardez seulement les données utiles au planning.');
        if (valuesOnly) {
          cells.push({ text });
          continue;
        }
        const fill = cell.fill;
        const solid = fill?.type === 'pattern' && fill.pattern === 'solid' ? fill.fgColor : undefined;
        const color = solid ? resolveExcelColor(solid as ExcelColorReference, colorContext) : null;
        if (solid && !color) throw invalid('Cette feuille utilise des couleurs de fond que Tempo ne sait pas lire sans les deviner (thème ou palette personnalisés). Enregistrez une copie avec des fonds de couleur standard ou des codes d’absence explicites.');
        cells.push({ text, ...(date ? { date } : {}), ...(formula ? { formula: true } : {}), ...(color ? { color } : {}) });
      }
      rows.push(cells);
    });
    return { name: sheet.name, rows, ...(!valuesOnly && conditional ? { conditionalFormattingIgnored: true } : {}) };
  });
}

export function workbookPreview(sheets: ExcelSheet[]) {
  return sheets.map((sheet) => ({
    name: sheet.name, rowCount: sheet.rows.length,
    columnCount: Math.max(0, ...sheet.rows.map((row) => row.length)),
    colors: [...new Set(sheet.rows.flatMap((row) => row.flatMap((cell) => cell.color ? [cell.color] : [])))].sort(),
    preview: sheet.rows.slice(0, 8).map((row) => row.slice(0, 12)),
  }));
}
