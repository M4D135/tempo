import { addDays, diffDays, eachDay, isValidISODate, isoWeekday } from '@/lib/dates';

export type ExcelCell = { text: string; date?: string; color?: string; formula?: boolean };
/** `conditionalFormattingIgnored` : la feuille avait des couleurs conditionnelles, lues comme absentes (seuls les fonds enregistrés comptent). */
export type ExcelSheet = { name: string; rows: ExcelCell[][]; conditionalFormattingIgnored?: boolean };
export type ExcelMapping = {
  sheet: number; format: 'list' | 'grid' | 'sauge'; headerRow: number;
  personColumn: number; startColumn: number; endColumn: number;
  startPartColumn: number; endPartColumn: number; firstDateColumn: number;
  absenceMarkers: string; absenceColors: string[];
  from: string; to: string; includeWeekends: boolean;
};
export type ReconciliationUser = { id: string; email: string; firstName: string; lastName: string };
export type ReconciliationLeave = { userId: string; startDate: string; endDate: string; startPart: string; endPart: string };
export type ReconciliationIssue = { row: number; person: string; message: string };
export type ReconciliationDifference = { name: string; date: string; part: 'Matin' | 'Après-midi'; source: 'Excel uniquement' | 'Tempo uniquement' };
export type ExcelReconciliation = {
  people: number; comparedHalves: number; matchingHalves: number; excelOnly: number; tempoOnly: number;
  differences: ReconciliationDifference[]; issues: ReconciliationIssue[];
  from: string; to: string; includeWeekends: boolean;
};

export class ExcelReconciliationError extends Error {}
const norm = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('fr');
const empty: ExcelCell = { text: '' };

export function parseExcelCivilDate(cell: ExcelCell): string | null {
  if (cell.formula) return null;
  if (cell.date && isValidISODate(cell.date)) return cell.date;
  const text = cell.text.trim();
  if (isValidISODate(text)) return text;
  const fr = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  const date = fr ? `${fr[3]}-${fr[2].padStart(2, '0')}-${fr[1].padStart(2, '0')}` : '';
  return isValidISODate(date) ? date : null;
}

function part(cell: ExcelCell): 'FULL' | 'MORNING' | 'AFTERNOON' | null {
  if (cell.formula) return null;
  const value = norm(cell.text);
  if (['', 'full', 'journée', 'journee', 'jour'].includes(value)) return 'FULL';
  if (['morning', 'matin', 'am'].includes(value)) return 'MORNING';
  if (['afternoon', 'après-midi', 'apres-midi', 'pm'].includes(value)) return 'AFTERNOON';
  return null;
}

export function occupiedHalves(leave: Omit<ReconciliationLeave, 'userId'>, date: string): number[] {
  if (date < leave.startDate || date > leave.endDate) return [];
  if (leave.startDate === leave.endDate) {
    if (leave.startPart === 'MORNING') return [0];
    if (leave.startPart === 'AFTERNOON') return [1];
  }
  if (date === leave.startDate && leave.startPart === 'AFTERNOON') return [1];
  if (date === leave.endDate && leave.endPart === 'MORNING') return [0];
  return [0, 1];
}

/** Compares presence in the calendar, never balances, leave reasons or HR decisions. */
export function reconcileExcel(sheet: ExcelSheet, mapping: ExcelMapping, users: ReconciliationUser[], leaves: ReconciliationLeave[]): ExcelReconciliation {
  if (!isValidISODate(mapping.from) || !isValidISODate(mapping.to) || mapping.from > mapping.to || diffDays(mapping.from, mapping.to) > 366) {
    throw new ExcelReconciliationError('Choisissez une période valide de 367 jours maximum.');
  }
  const issues: ReconciliationIssue[] = [];
  const coverage = new Map<string, Set<string>>();
  const imported = new Map<string, Set<string>>();
  const uncertainSlots = new Map<string, Set<string>>();
  const excluded = new Set<string>();
  const identifiers = new Map<string, Set<string>>();
  for (const user of users) {
    for (const value of [user.email, `${user.firstName} ${user.lastName}`, `${user.lastName} ${user.firstName}`, user.firstName]) {
      const key = norm(value);
      if (!key) continue;
      const ids = identifiers.get(key) ?? new Set(); ids.add(user.id); identifiers.set(key, ids);
    }
  }
  const inPeriod = (date: string) => date >= mapping.from && date <= mapping.to && (mapping.includeWeekends || isoWeekday(date) <= 5);
  const period = eachDay(mapping.from, mapping.to).filter(inPeriod);
  const issue = (row: number, person: string, message: string) => { issues.push({ row, person, message }); };
  function identify(row: ExcelCell[], index: number): { id: string; person: string } | null {
    const cell = row[mapping.format === 'sauge' ? 0 : mapping.personColumn - 1] ?? empty;
    const person = cell.text.trim();
    if (!person) return null;
    const ids = !cell.formula ? identifiers.get(norm(person)) : undefined;
    if (!ids || ids.size !== 1) {
      issue(index + 1, person, ids?.size ? 'Nom ambigu : utilisez l’adresse e-mail ou le nom complet.' : 'Personne non reconnue dans votre périmètre.');
      return null;
    }
    const id = [...ids][0];
    if (!coverage.has(id)) { coverage.set(id, new Set()); imported.set(id, new Set()); uncertainSlots.set(id, new Set()); }
    return { id, person };
  }
  const excludeSlots = (id: string, date: string, halves: number[]) => {
    for (const half of halves) {
      const slot = `${date}:${half}`;
      coverage.get(id)!.delete(slot); imported.get(id)!.delete(slot); uncertainSlots.get(id)!.add(slot);
    }
  };
  const add = (id: string, date: string, halves: number[], absent: boolean, row = 0) => {
    if (!inPeriod(date)) return;
    for (const half of halves) {
      const key = `${date}:${half}`;
      if (uncertainSlots.get(id)!.has(key)) continue;
      if (mapping.format !== 'list' && coverage.get(id)!.has(key) && imported.get(id)!.has(key) !== absent) {
        excludeSlots(id, date, [half]);
        const user = users.find((item) => item.id === id)!;
        issue(row, `${user.firstName} ${user.lastName}`, `${date} : lignes contradictoires, demi-journée exclue.`);
        continue;
      }
      coverage.get(id)!.add(key);
      if (absent) imported.get(id)!.add(key);
    }
  };
  const markers = new Set(mapping.absenceMarkers.split(/[,;\n]/).map(norm).filter(Boolean));
  const absence = (cell: ExcelCell): boolean | null => {
    if (cell.formula) return null;
    if (markers.has(norm(cell.text))) return true;
    if (cell.text.trim()) return null;
    return !!cell.color && mapping.absenceColors.includes(cell.color);
  };

  if (mapping.format === 'list') {
    sheet.rows.slice(mapping.headerRow).forEach((row, offset) => {
      const index = mapping.headerRow + offset;
      const person = identify(row, index); if (!person) return;
      const startDate = parseExcelCivilDate(row[mapping.startColumn - 1] ?? empty);
      const endDate = parseExcelCivilDate(row[mapping.endColumn - 1] ?? empty);
      const startPart = part(row[mapping.startPartColumn - 1] ?? empty);
      const endPart = part(row[mapping.endPartColumn - 1] ?? empty);
      if (!startDate || !endDate || !startPart || !endPart || startDate > endDate || diffDays(startDate, endDate) > 366
        || (startDate !== endDate && (startPart === 'MORNING' || endPart === 'AFTERNOON'))
        || (startDate === endDate && startPart !== endPart)) {
        excluded.add(person.id);
        issue(index + 1, person.person, 'Période ou demi-journée invalide. Cette personne est exclue de la comparaison pour éviter un faux écart.');
        return;
      }
      for (const date of period) add(person.id, date, [0, 1], false);
      for (const date of eachDay(startDate, endDate)) add(person.id, date, occupiedHalves({ startDate, endDate, startPart, endPart }, date), true);
    });
  } else if (mapping.format === 'grid') {
    const header = sheet.rows[mapping.headerRow - 1] ?? [];
    const dates = header.map((cell, col) => col >= mapping.firstDateColumn - 1 ? parseExcelCivilDate(cell) : null);
    header.forEach((cell, col) => {
      if (col >= mapping.firstDateColumn - 1 && !dates[col] && cell.text.trim()) issue(mapping.headerRow, 'En-tête', `Colonne ${col + 1} : date non reconnue, colonne exclue.`);
    });
    if (!dates.some((date) => date && inPeriod(date))) throw new ExcelReconciliationError('Aucune date reconnue dans la ligne d’en-tête sur cette période. Utilisez des dates Excel ou JJ/MM/AAAA.');
    const unique = dates.filter((date): date is string => !!date);
    if (new Set(unique).size !== unique.length) throw new ExcelReconciliationError('Deux colonnes portent la même date. Ce format attend une colonne par journée.');
    sheet.rows.slice(mapping.headerRow).forEach((row, offset) => {
      const index = mapping.headerRow + offset;
      const person = identify(row, index); if (!person) return;
      dates.forEach((date, col) => {
        if (!date || !inPeriod(date)) return;
        const cell = row[col] ?? empty;
        const value = absence(cell);
        if (value === null) { excludeSlots(person.id, date, [0, 1]); issue(index + 1, person.person, `${date} : cellule non interprétée (code inconnu ou formule), journée exclue.`); return; }
        add(person.id, date, [0, 1], value, index + 1);
      });
    });
  } else {
    let month: string | null = null;
    let monthCount = 0;
    sheet.rows.forEach((row, index) => {
      const possibleMonth = parseExcelCivilDate(row[0] ?? empty);
      if (possibleMonth?.endsWith('-01')) { month = possibleMonth; monthCount++; return; }
      if (!month || index < mapping.headerRow) return;
      const person = identify(row, index); if (!person) return;
      for (let day = 1; day <= 31; day++) {
        const date = addDays(month, day - 1);
        if (date.slice(0, 7) !== month.slice(0, 7)) break;
        if (!inPeriod(date)) continue;
        for (const half of [0, 1]) {
          const value = absence(row[1 + (day - 1) * 2 + half] ?? empty);
          if (value === null) { excludeSlots(person.id, date, [half]); issue(index + 1, person.person, `${date} : cellule non interprétée, demi-journée exclue.`); continue; }
          add(person.id, date, [half], value, index + 1);
        }
      }
    });
    if (!monthCount) throw new ExcelReconciliationError('Aucun bloc mensuel SAUGE reconnu. Choisissez le format planning ou liste.');
  }

  const tempo = new Map<string, Set<string>>();
  for (const leave of leaves) {
    if (!coverage.has(leave.userId)) continue;
    const slots = tempo.get(leave.userId) ?? new Set<string>();
    for (const date of period) for (const half of occupiedHalves(leave, date)) slots.add(`${date}:${half}`);
    tempo.set(leave.userId, slots);
  }
  const differences: ReconciliationDifference[] = [];
  let comparedHalves = 0, matchingHalves = 0, excelOnly = 0, tempoOnly = 0, people = 0;
  for (const [id, slots] of coverage) {
    if (excluded.has(id) || !slots.size) continue;
    people++;
    const user = users.find((u) => u.id === id)!;
    for (const slot of slots) {
      const excelAbsent = imported.get(id)!.has(slot), tempoAbsent = tempo.get(id)?.has(slot) ?? false;
      comparedHalves++;
      if (excelAbsent === tempoAbsent) { if (excelAbsent) matchingHalves++; continue; }
      if (excelAbsent) excelOnly++; else tempoOnly++;
      differences.push({ name: `${user.firstName} ${user.lastName}`, date: slot.slice(0, 10), part: slot.endsWith(':0') ? 'Matin' : 'Après-midi', source: excelAbsent ? 'Excel uniquement' : 'Tempo uniquement' });
    }
  }
  if (comparedHalves > 150_000 || differences.length > 20_000 || issues.length > 5_000) throw new ExcelReconciliationError('Ce rapprochement est trop volumineux. Réduisez la période ou le nombre de personnes.');
  differences.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name, 'fr') || (a.part === 'Matin' ? -1 : 1));
  return { people, comparedHalves, matchingHalves, excelOnly, tempoOnly, differences, issues, from: mapping.from, to: mapping.to, includeWeekends: mapping.includeWeekends };
}
