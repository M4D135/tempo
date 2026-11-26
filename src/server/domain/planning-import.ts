// Import d'un planning Excel « en blocs mensuels » (format SAUGE) : moteur PUR.
// Une feuille par année ; pour chaque mois, une ligne d'en-tête (le mois en
// colonne A, les jours 1, 2… en B, D…) puis une ligne par personne (le nom en
// colonne A, deux colonnes par jour : matin puis après-midi). Une absence est
// une cellule VIDE d'une couleur d'absence, ou une cellule portant un code
// d'absence ; tout autre texte (affectations M, F, R, D…) signifie « présent ».
//
// readPlanningGrid lit la feuille ; planPlanningImport rapproche les noms des
// comptes, compare avec les absences déjà dans Tempo et regroupe les
// demi-journées absentes en absences continues. Aucune I/O ici : le service
// fournit les comptes, les absences existantes et les jours travaillés.

import type { ExcelCell, ExcelSheet } from '@/server/domain/excel-reconciliation';
import { occupiedHalves } from '@/server/domain/excel-reconciliation';
import type { DayPart } from '@/server/domain/duration';
import { validateParts } from '@/server/domain/duration';
import { isValidISODate, diffDays, isoWeekday, eachDay } from '@/lib/dates';

export type Half = 0 | 1;

export class PlanningImportError extends Error {}

export interface GridHalf {
  date: string;
  half: Half;
  text: string;
  color?: string;
  formula?: boolean;
  row: number;
}

export interface GridPerson {
  key: string;
  name: string;
  rows: number[];
  halves: GridHalf[];
}

export interface GridMonth {
  month: string;
  headerRow: number;
  personRows: number;
}

export interface GridIssue {
  row: number;
  person: string | null;
  code: string;
  message: string;
}

export interface PlanningGrid {
  year: number | null;
  months: GridMonth[];
  people: GridPerson[];
  codes: Array<{ code: string; count: number }>;
  colors: Array<{ color: string; count: number; emptyCount: number; weekendCount: number }>;
  issues: GridIssue[];
}

export interface PlanningUser {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  displayName: string | null;
}

export interface PlanningLeave {
  userId: string;
  startDate: string;
  endDate: string;
  startPart: DayPart;
  endPart: DayPart;
}

export interface PlanningMapping {
  from: string;
  to: string;
  absenceColors: string[];
  codeTypes: Record<string, string | null>;
  defaultLeaveTypeId: string;
  createMissing: boolean;
  excluded: string[];
}

export type PersonDecision =
  | { kind: 'existing'; userId: string }
  | { kind: 'new'; email: string }
  | { kind: 'ambiguous'; candidates: number }
  | { kind: 'unknown' }
  | { kind: 'excluded' };

export interface PlannedRequest {
  personKey: string;
  leaveTypeId: string;
  startDate: string;
  endDate: string;
  startPart: DayPart;
  endPart: DayPart;
  halves: number;
}

export interface PlanningPersonPlan {
  key: string;
  name: string;
  rows: number[];
  decision: PersonDecision;
  absentHalves: number;
  alreadyInTempo: number;
  tempoOnly: number;
  nonWorkedIgnored: number;
  uncertain: number;
  requests: PlannedRequest[];
}

export interface PlanningPlan {
  people: PlanningPersonPlan[];
  requests: PlannedRequest[];
  totals: {
    people: number;
    existing: number;
    created: number;
    skipped: number;
    requests: number;
    halves: number;
    alreadyInTempo: number;
    tempoOnly: number;
    nonWorkedIgnored: number;
    uncertain: number;
  };
  issues: GridIssue[];
  issueCount: number;
}

// --- Normalisations ---

export function normalizePersonName(value: string): string {
  return value
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase('fr');
}

export function normalizeCode(value: string): string {
  return value
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleUpperCase('fr');
}

// --- Constantes internes ---

/** Noms de mois reconnus, sans accents : noms complets français et anglais, abréviations françaises usuelles. */
const MONTHS: Record<string, number> = {
  janvier: 1, janv: 1, january: 1,
  fevrier: 2, fevr: 2, february: 2,
  mars: 3, march: 3,
  avril: 4, avr: 4, april: 4,
  mai: 5, may: 5,
  juin: 6, june: 6,
  juillet: 7, juil: 7, july: 7,
  aout: 8, august: 8,
  septembre: 9, sept: 9, september: 9,
  octobre: 10, oct: 10, october: 10,
  novembre: 11, nov: 11, november: 11,
  decembre: 12, dec: 12, december: 12,
};

const MOIS_NOMS: string[] = [
  'janvier', 'février', 'mars', 'avril', 'mai', 'juin',
  'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre',
];

function stripAccents(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function isWeekend(date: string): boolean {
  const w = isoWeekday(date);
  return w === 6 || w === 7;
}

function monthStart(year: number, month: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`;
}

function daysInMonth(year: number, month: number): number {
  return diffDays(monthStart(year, month), month === 12 ? monthStart(year + 1, 1) : monthStart(year, month + 1));
}

function monthLabel(month: number): string {
  return MOIS_NOMS[month - 1];
}

function formatJJMMAAAA(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

// --- Lecture de la grille ---

interface ParsedHeader {
  month: number;
  year: number | null;
}

function parseMonthFromCell(cell: ExcelCell | undefined, sheetName: string, optionsYear: number | null): ParsedHeader | null {
  if (!cell || cell.formula) return null;

  // Cas 1 : date Excel
  if (cell.date && isValidISODate(cell.date)) {
    const parts = cell.date.split('-');
    const y = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10);
    if (m >= 1 && m <= 12) return { month: m, year: y };
  }

  // Cas 2 : texte contenant un nom de mois
  const text = cell.text.trim();
  if (!text) return null;

  // Extraire une année de 4 chiffres (19xx ou 20xx)
  const yearMatch = text.match(/\b(19\d{2}|20\d{2})\b/);
  let year: number | null = yearMatch ? parseInt(yearMatch[1], 10) : null;

  // Chercher un mot (suite de lettres) qui désigne un mois, accents et casse ignorés.
  const words = stripAccents(text.toLocaleLowerCase('fr')).match(/\p{L}+/gu) ?? [];
  let month: number | null = null;
  for (const w of words) {
    if (MONTHS[w] !== undefined) { month = MONTHS[w]; break; }
  }

  if (month === null) return null;

  // Année manquante : options.year, puis année dans sheet.name
  if (year === null) {
    if (optionsYear !== null) {
      year = optionsYear;
    } else {
      const sheetYearMatch = sheetName.match(/\b(20\d{2})\b/);
      if (sheetYearMatch) year = parseInt(sheetYearMatch[1], 10);
    }
  }

  return { month, year };
}

function isHeaderRow(rows: ExcelCell[][], rowIndex: number): boolean {
  const row = rows[rowIndex];
  if (!row) return false;
  const colA = row[0];
  if (!colA || colA.formula) return false;
  const colB = row[1];
  const colD = row[3];
  const bText = colB ? colB.text.trim() : '';
  const dText = colD ? colD.text.trim() : '';
  return bText === '1' && dText === '2';
}

function getCell(rows: ExcelCell[][], rowIdx: number, colIdx: number): ExcelCell {
  const row = rows[rowIdx];
  if (!row) return { text: '' };
  const cell = row[colIdx];
  if (!cell) return { text: '' };
  return cell;
}

export function readPlanningGrid(sheet: ExcelSheet, options?: { year?: number | null }): PlanningGrid {
  const optionsYear = options?.year ?? null;
  const rows = sheet.rows;
  const issues: GridIssue[] = [];
  const months: GridMonth[] = [];
  const peopleMap = new Map<string, GridPerson>();
  const codesMap = new Map<string, number>();
  const colorsMap = new Map<string, { count: number; emptyCount: number; weekendCount: number }>();
  let year: number | null = null;

  // Détecter les lignes d'en-tête
  interface MonthBlock {
    headerRow: number;
    month: number;
    year: number | null;
    personRows: number[];
  }
  const blocks: MonthBlock[] = [];

  let i = 0;
  while (i < rows.length) {
    if (isHeaderRow(rows, i)) {
      const headerCell = getCell(rows, i, 0);
      const parsed = parseMonthFromCell(headerCell, sheet.name, optionsYear);
      if (parsed === null) {
        // Pas un mois reconnu → pas un en-tête valide, ignorer cette ligne
        i++;
        continue;
      }
      const block: MonthBlock = { headerRow: i, month: parsed.month, year: parsed.year, personRows: [] };
      blocks.push(block);
      i++;
      // Collecter les lignes de personnes jusqu'au prochain en-tête ou fin
      while (i < rows.length && !isHeaderRow(rows, i)) {
        block.personRows.push(i);
        i++;
      }
    } else {
      i++;
    }
  }

  // Traiter chaque bloc
  for (const block of blocks) {
    const { headerRow, month, year: blockYear, personRows } = block;

    // Vérifier le layout des jours
    const effectiveYear = blockYear ?? optionsYear;
    if (effectiveYear === null) {
      issues.push({
        row: headerRow + 1,
        person: null,
        code: 'year_missing',
        message: `Année introuvable pour ${monthLabel(month)} : indiquez l'année du planning.`,
      });
      continue;
    }

    const dim = daysInMonth(effectiveYear, month);
    let layoutOk = true;
    for (let d = 1; d <= dim; d++) {
      const morningCol = 1 + (d - 1) * 2;
      const headerCell = getCell(rows, headerRow, morningCol);
      const txt = headerCell.text.trim();
      if (txt !== '' && txt !== String(d)) {
        layoutOk = false;
        break;
      }
    }

    if (!layoutOk) {
      issues.push({
        row: headerRow + 1,
        person: null,
        code: 'layout_mismatch',
        message: `Les jours de ${monthLabel(month)} ${effectiveYear} ne sont pas sur deux colonnes (matin et après-midi) : ce planning n'est pas au format attendu.`,
      });
      continue;
    }

    // Enregistrer le mois
    months.push({
      month: `${effectiveYear}-${String(month).padStart(2, '0')}-01`,
      headerRow: headerRow + 1,
      personRows: personRows.length,
    });

    if (year === null) year = effectiveYear;

    // Traiter les lignes de personnes
    for (const rowIdx of personRows) {
      const colA = getCell(rows, rowIdx, 0);
      if (colA.formula) {
        issues.push({
          row: rowIdx + 1,
          person: null,
          code: 'formula_name',
          message: `Ligne ${rowIdx + 1} : le nom est une formule, ligne ignorée.`,
        });
        continue;
      }
      if (colA.date) continue;
      const nameText = colA.text.trim();
      if (!/\p{L}/u.test(nameText)) continue;

      const name = nameText.replace(/\s+/g, ' ');
      const key = normalizePersonName(name);

      if (!peopleMap.has(key)) {
        peopleMap.set(key, { key, name, rows: [], halves: [] });
      }
      const person = peopleMap.get(key)!;
      const excelRow = rowIdx + 1;
      if (!person.rows.includes(excelRow)) person.rows.push(excelRow);

      // Lire les demi-journées
      for (let d = 1; d <= dim; d++) {
        const date = `${effectiveYear}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const morningCol = 1 + (d - 1) * 2;
        const afternoonCol = 2 + (d - 1) * 2;

        const morningCell = getCell(rows, rowIdx, morningCol);
        const afternoonCell = getCell(rows, rowIdx, afternoonCol);

        const morningHalf: GridHalf = {
          date,
          half: 0,
          text: morningCell.text.trim(),
          color: morningCell.color,
          formula: morningCell.formula,
          row: excelRow,
        };
        const afternoonHalf: GridHalf = {
          date,
          half: 1,
          text: afternoonCell.text.trim(),
          color: afternoonCell.color,
          formula: afternoonCell.formula,
          row: excelRow,
        };

        person.halves.push(morningHalf, afternoonHalf);

        // Compter les codes (non vides, non formules)
        for (const h of [morningHalf, afternoonHalf]) {
          if (h.text && !h.formula) {
            const code = normalizeCode(h.text);
            codesMap.set(code, (codesMap.get(code) ?? 0) + 1);
          }
        }

        // Compter les couleurs
        for (const h of [morningHalf, afternoonHalf]) {
          if (h.color) {
            const c = h.color.toUpperCase();
            if (!colorsMap.has(c)) {
              colorsMap.set(c, { count: 0, emptyCount: 0, weekendCount: 0 });
            }
            const entry = colorsMap.get(c)!;
            entry.count++;
            if (!h.text) entry.emptyCount++;
            if (isWeekend(date)) entry.weekendCount++;
          }
        }
      }
    }
  }

  // Construire les tableaux triés
  const codes = Array.from(codesMap.entries())
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));

  const colors = Array.from(colorsMap.entries())
    .map(([color, stats]) => ({ color, ...stats }))
    .sort((a, b) => b.count - a.count || a.color.localeCompare(b.color));

  const people = Array.from(peopleMap.values());
  for (const p of people) {
    p.rows.sort((a, b) => a - b);
  }

  // Au moins un mois lisible. Une année manquante n'est pas un refus : l'écran
  // la demande. Des mois tous mal construits : le premier défaut explique.
  if (months.length === 0 && !issues.some((issue) => issue.code === 'year_missing')) {
    const layout = issues.find((issue) => issue.code === 'layout_mismatch');
    throw new PlanningImportError(layout?.message
      ?? 'Aucun bloc mensuel reconnu : la colonne A doit porter le mois (par exemple « Janvier 2026 » ou une date) et les colonnes B et D les jours 1 et 2.');
  }

  return {
    year,
    months,
    people,
    codes,
    colors,
    issues,
  };
}

// --- localLoginFor ---

/**
 * Identifiant de connexion local d'une personne sans compte, tiré du nom écrit
 * dans le planning : « Camille » → « camille@tempo.local », « Zoé Essai » →
 * « zoe.essai@tempo.local » (sans accents, une suite de caractères hors [a-z0-9]
 * devient un point), puis « zoe.essai.2@tempo.local »… le premier libre.
 */
export function localLoginFor(name: string, taken: ReadonlySet<string>): string {
  const base = stripAccents(name)
    .toLocaleLowerCase('fr')
    .replace(/[^a-z0-9]+/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 48)
    .replace(/\.+$/, '') || 'personne';
  let candidate = `${base}@tempo.local`;
  for (let suffix = 2; taken.has(candidate.toLowerCase()); suffix++) candidate = `${base}.${suffix}@tempo.local`;
  return candidate;
}

// --- planPlanningImport ---

type HalfState = 'absent' | 'present' | 'uncertain' | 'unknown';
/** `marked` : présence écrite (une affectation M, F…), pas seulement une cellule vide. */
interface HalfReading { state: HalfState; leaveTypeId: string | null; marked?: boolean }

const sameReading = (a: HalfReading, b: HalfReading) => a.state === b.state && a.leaveTypeId === b.leaveTypeId;

/** Parties d'une absence qui va de la demi-journée `first` à la demi-journée `last` (incluses). */
function partsFor(first: { date: string; half: Half }, last: { date: string; half: Half }): { startPart: DayPart; endPart: DayPart } {
  if (first.date === last.date) {
    const part: DayPart = first.half === last.half ? (first.half === 0 ? 'MORNING' : 'AFTERNOON') : 'FULL';
    return { startPart: part, endPart: part };
  }
  return { startPart: first.half === 1 ? 'AFTERNOON' : 'FULL', endPart: last.half === 0 ? 'MORNING' : 'FULL' };
}

export function planPlanningImport(input: {
  grid: PlanningGrid;
  mapping: PlanningMapping;
  users: PlanningUser[];
  leaves: PlanningLeave[];
  takenEmails: ReadonlySet<string>;
  worked: (personKey: string, userId: string | null, date: string, half: Half) => boolean;
}): PlanningPlan {
  const { grid, mapping, users, leaves, takenEmails, worked } = input;
  const { from, to } = mapping;

  if (!isValidISODate(from) || !isValidISODate(to) || from > to || diffDays(from, to) > 366) {
    throw new PlanningImportError('Choisissez une période valide de 367 jours maximum.');
  }
  const excludedSet = new Set(mapping.excluded.map((key) => normalizePersonName(key)));
  const nonExcluded = grid.people.filter((person) => !excludedSet.has(person.key));
  if (nonExcluded.length > 500) {
    throw new PlanningImportError('Ce planning compte plus de 500 personnes. Importez-le en plusieurs feuilles.');
  }

  // Index des comptes : une clé peut viser plusieurs comptes, un compte jamais deux fois la même clé
  // (un compte créé par un import a prénom = nom affiché et pas de nom de famille).
  const userIndex = new Map<string, Set<string>>();
  for (const user of users) {
    const keys = [user.email, `${user.firstName} ${user.lastName}`, `${user.lastName} ${user.firstName}`, user.firstName, user.displayName ?? '']
      .map((value) => normalizePersonName(value))
      .filter(Boolean);
    for (const key of keys) {
      const ids = userIndex.get(key) ?? new Set<string>();
      ids.add(user.id);
      userIndex.set(key, ids);
    }
  }
  const taken = new Set<string>([...takenEmails, ...users.map((user) => user.email)].map((email) => email.toLowerCase()));
  const absenceColors = new Set(mapping.absenceColors.map((color) => color.toUpperCase()));
  const leavesByUser = new Map<string, PlanningLeave[]>();
  for (const leave of leaves) {
    const list = leavesByUser.get(leave.userId) ?? [];
    list.push(leave);
    leavesByUser.set(leave.userId, list);
  }
  const periodDates = eachDay(from, to);

  const personPlans: PlanningPersonPlan[] = [];
  const allRequests: PlannedRequest[] = [];
  const planIssues: GridIssue[] = [];
  const assignedUsers = new Map<string, string>(); // compte → premier nom du planning qui le vise
  const skippedPlan = (person: GridPerson, decision: PersonDecision): PlanningPersonPlan => ({
    key: person.key, name: person.name, rows: person.rows, decision,
    absentHalves: 0, alreadyInTempo: 0, tempoOnly: 0, nonWorkedIgnored: 0, uncertain: 0, requests: [],
  });

  for (const person of grid.people) {
    if (excludedSet.has(person.key)) { personPlans.push(skippedPlan(person, { kind: 'excluded' })); continue; }

    // Identification
    const ids = [...(userIndex.get(person.key) ?? [])];
    let decision: PersonDecision;
    const issue = (code: string, message: string) => planIssues.push({ row: person.rows[0] ?? 0, person: person.name, code, message });
    if (ids.length === 1 && assignedUsers.has(ids[0])) {
      decision = { kind: 'ambiguous', candidates: 1 };
      issue('ambiguous', `${person.name} : ce compte est déjà associé à « ${assignedUsers.get(ids[0])} » dans ce planning.`);
    } else if (ids.length === 1) {
      decision = { kind: 'existing', userId: ids[0] };
      assignedUsers.set(ids[0], person.name);
    } else if (ids.length > 1) {
      decision = { kind: 'ambiguous', candidates: ids.length };
      issue('ambiguous', `${person.name} : plusieurs comptes portent ce nom. Renommez la ligne avec le nom complet ou l'adresse e-mail.`);
    } else if (mapping.createMissing) {
      const email = localLoginFor(person.name, taken);
      taken.add(email);
      decision = { kind: 'new', email };
    } else {
      decision = { kind: 'unknown' };
      issue('unknown_person', `${person.name} : aucun compte Tempo ne porte ce nom.`);
    }
    if (decision.kind !== 'existing' && decision.kind !== 'new') { personPlans.push(skippedPlan(person, decision)); continue; }
    const userId = decision.kind === 'existing' ? decision.userId : null;

    // Lecture des demi-journées de la période. Plusieurs cellules pour la même
    // demi-journée (lignes en double) : identiques, une seule compte ; sinon la
    // demi-journée est incertaine.
    const cellsByHalf = new Map<string, GridHalf[]>();
    for (const cell of person.halves) {
      if (cell.date < from || cell.date > to) continue;
      const key = `${cell.date}|${cell.half}`;
      const list = cellsByHalf.get(key) ?? [];
      list.push(cell);
      cellsByHalf.set(key, list);
    }
    const formulaMonths = new Set<string>();
    const readCell = (cell: GridHalf): HalfReading => {
      const text = cell.text.trim();
      if (text) {
        const type = mapping.codeTypes[normalizeCode(text)] ?? null;
        return type ? { state: 'absent', leaveTypeId: type } : { state: 'present', leaveTypeId: null, marked: true };
      }
      if (cell.color && absenceColors.has(cell.color.toUpperCase())) return { state: 'absent', leaveTypeId: mapping.defaultLeaveTypeId };
      return { state: 'present', leaveTypeId: null };
    };
    const reading = (date: string, half: Half): HalfReading => {
      const cells = cellsByHalf.get(`${date}|${half}`);
      if (!cells?.length) return { state: 'unknown', leaveTypeId: null };
      const formula = cells.find((cell) => cell.formula);
      if (formula) {
        const month = date.slice(0, 7);
        if (!formulaMonths.has(month)) {
          formulaMonths.add(month);
          planIssues.push({ row: formula.row, person: person.name, code: 'formula',
            message: `${person.name}, ${monthLabel(Number(month.slice(5, 7)))} ${month.slice(0, 4)} : cellule calculée ignorée.` });
        }
        return { state: 'uncertain', leaveTypeId: null };
      }
      const readings = cells.map(readCell);
      if (readings.every((item) => sameReading(item, readings[0]))) return { ...readings[0], marked: readings.some((item) => item.marked) };
      planIssues.push({ row: cells[0].row, person: person.name, code: 'contradiction',
        message: `${person.name}, ${formatJJMMAAAA(date)} : lignes contradictoires, demi-journée ignorée.` });
      return { state: 'uncertain', leaveTypeId: null };
    };

    // Demi-journées déjà occupées dans Tempo (une personne à créer n'en a aucune).
    const occupied = new Set<string>();
    for (const leave of userId ? leavesByUser.get(userId) ?? [] : []) {
      const start = leave.startDate > from ? leave.startDate : from;
      const end = leave.endDate < to ? leave.endDate : to;
      if (start > end) continue;
      for (const date of eachDay(start, end)) for (const half of occupiedHalves(leave, date)) occupied.add(`${date}|${half}`);
    }

    // Regroupement : une absence commence et finit sur une demi-journée absente
    // travaillée ; elle enjambe les demi-journées non travaillées (week-end,
    // férié, temps partiel) laissées vides ou marquées absentes, et s'arrête sur
    // tout le reste — y compris une affectation écrite un jour non travaillé :
    // couper ne change pas la durée, enjamber montrerait absente une personne
    // que le planning dit présente.
    const plan: PlanningPersonPlan = { ...skippedPlan(person, decision), requests: [] };
    let open: { leaveTypeId: string; first: { date: string; half: Half }; last: { date: string; half: Half }; halves: number } | null = null;
    const close = () => {
      if (!open) return;
      const request: PlannedRequest = { personKey: person.key, leaveTypeId: open.leaveTypeId, startDate: open.first.date, endDate: open.last.date, ...partsFor(open.first, open.last), halves: open.halves };
      validateParts(request.startDate, request.endDate, request.startPart, request.endPart);
      plan.requests.push(request);
      open = null;
    };
    for (const date of periodDates) {
      for (const half of [0, 1] as const) {
        const current = reading(date, half);
        const isWorked = worked(person.key, userId, date, half);
        if (current.state === 'absent') plan.absentHalves++;
        if (current.state === 'uncertain') plan.uncertain++;
        if (occupied.has(`${date}|${half}`)) {
          // Les compteurs ne parlent que des demi-journées travaillées, comme au premier import.
          if (current.state === 'absent') { if (isWorked) plan.alreadyInTempo++; else plan.nonWorkedIgnored++; }
          else if (current.state === 'present' && isWorked) plan.tempoOnly++;
          close();
          continue;
        }
        if (current.state === 'unknown' || current.state === 'uncertain') { close(); continue; }
        if (!isWorked) {
          if (current.state === 'absent') plan.nonWorkedIgnored++;
          else if (current.marked) close();
          continue;
        }
        if (current.state === 'present') { close(); continue; }
        const leaveTypeId = current.leaveTypeId as string;
        if (open && open.leaveTypeId === leaveTypeId) { open.last = { date, half }; open.halves++; continue; }
        close();
        open = { leaveTypeId, first: { date, half }, last: { date, half }, halves: 1 };
      }
    }
    close();

    if (allRequests.length + plan.requests.length > 10_000) {
      throw new PlanningImportError('Ce planning produirait plus de 10 000 absences. Réduisez la période.');
    }
    allRequests.push(...plan.requests);
    personPlans.push(plan);
  }

  const sum = (pick: (plan: PlanningPersonPlan) => number) => personPlans.reduce((total, plan) => total + pick(plan), 0);
  const totals = {
    people: nonExcluded.length,
    existing: personPlans.filter((plan) => plan.decision.kind === 'existing').length,
    created: personPlans.filter((plan) => plan.decision.kind === 'new').length,
    skipped: personPlans.filter((plan) => plan.decision.kind === 'ambiguous' || plan.decision.kind === 'unknown' || plan.decision.kind === 'excluded').length,
    requests: allRequests.length,
    halves: allRequests.reduce((total, request) => total + request.halves, 0),
    alreadyInTempo: sum((plan) => plan.alreadyInTempo),
    tempoOnly: sum((plan) => plan.tempoOnly),
    nonWorkedIgnored: sum((plan) => plan.nonWorkedIgnored),
    uncertain: sum((plan) => plan.uncertain),
  };
  const allIssues = [...grid.issues, ...planIssues];
  return { people: personPlans, requests: allRequests, totals, issues: allIssues.slice(0, 2000), issueCount: allIssues.length };
}

// --- planFingerprintInput ---

export function planFingerprintInput(plan: PlanningPlan): string {
  const peopleData = plan.people.map(p => ({
    key: p.key,
    decision: p.decision,
    requests: p.requests.map(r => ({
      personKey: r.personKey,
      leaveTypeId: r.leaveTypeId,
      startDate: r.startDate,
      endDate: r.endDate,
      startPart: r.startPart,
      endPart: r.endPart,
      halves: r.halves,
    })),
  }));

  const fingerprint = {
    people: peopleData,
    totals: {
      people: plan.totals.people,
      existing: plan.totals.existing,
      created: plan.totals.created,
      skipped: plan.totals.skipped,
      requests: plan.totals.requests,
      halves: plan.totals.halves,
      alreadyInTempo: plan.totals.alreadyInTempo,
      tempoOnly: plan.totals.tempoOnly,
      nonWorkedIgnored: plan.totals.nonWorkedIgnored,
      uncertain: plan.totals.uncertain,
    },
  };

  return JSON.stringify(fingerprint);
}
