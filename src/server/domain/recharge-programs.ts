// Moteur PUR des programmes de recharge : récurrences (ponctuelle, mensuelle,
// annuelle), clamp du jour (31 → fin de mois, 29 février documenté), fin
// optionnelle, bornes d'activation, clés d'idempotence. Aucune I/O, Prisma ni
// horloge : les dates sont des chaînes civiles fournies par l'appelant.
//
// Le clamp est volontairement explicite : une recharge « le 31 » crédite le
// dernier jour des mois de 30 jours et le 28/29 février ; une recharge « le
// 29 février » tombe donc le 29 les années bissextiles et le 28 sinon.

export type RechargeCadence = 'ONCE' | 'MONTHLY' | 'YEARLY';
export type RechargeScope = 'ALL_ACTIVE' | 'TEAM' | 'USERS';

/**
 * Statuts d'exécution d'une occurrence :
 * - POSTED    : au moins un crédit posé, aucun échec technique ;
 * - COMPLETED : occurrence entièrement soldée, y compris sans crédit (aucun
 *               bénéficiaire, comptes gelés/verrouillés, exercice clos) ;
 * - PARTIAL   : crédits posés + au moins un échec technique, rejouable ;
 * - FAILED    : aucun crédit et au moins un échec technique, rejouable ;
 * - SKIPPED   : occurrence abandonnée explicitement par un administrateur ;
 * - DEFERRED  : clôture encore PENDING, à rejouer plus tard (jamais définitif).
 * Un réessai automatique rejoue PARTIAL, FAILED, DEFERRED et RUNNING (reprise
 * après arrêt brutal). Un rattrapage explicite vise uniquement DEFERRED,
 * PARTIAL ou FAILED ; COMPLETED et les autres statuts terminaux sont refusés.
 */
export type RechargeRunStatus =
  | 'RUNNING'
  | 'POSTED'
  | 'COMPLETED'
  | 'PARTIAL'
  | 'FAILED'
  | 'SKIPPED'
  | 'DEFERRED';

/** Statuts qu'un worker peut rejouer sans décision humaine. */
export const RECHARGE_REPLAYABLE_RUN_STATUSES: ReadonlySet<string> = new Set(['PARTIAL', 'FAILED', 'DEFERRED', 'RUNNING']);
/** Statuts qui ne doivent plus être repris automatiquement. */
export const RECHARGE_TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set(['POSTED', 'COMPLETED', 'SKIPPED']);
export function isRechargeRunTerminal(status: string): boolean {
  return RECHARGE_TERMINAL_RUN_STATUSES.has(status);
}
/** Vrai pour un run que le worker ou un rattrapage explicite peut reprendre. */
export function isRechargeRunReplayable(status: string): boolean {
  return RECHARGE_REPLAYABLE_RUN_STATUSES.has(status);
}

export interface RechargeSpec {
  cadence: RechargeCadence;
  /** Date civile de première attribution (YYYY-MM-DD). */
  firstDate: string;
  /** Fin optionnelle : aucune occurrence strictement après cette date. */
  endDate?: string | null;
  /** Jour du mois pour MONTHLY (1..31). Défaut : jour de firstDate. */
  dayOfMonth?: number | null;
  /** Mois pour YEARLY (1..12). Défaut : mois de firstDate. */
  monthOfYear?: number | null;
}

const MONTH_NAMES_FR = [
  'janvier', 'février', 'mars', 'avril', 'mai', 'juin',
  'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre',
];

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function parts(iso: string): [number, number, number] {
  const [y, m, d] = iso.split('-').map(Number);
  return [y, m, d];
}

function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  const table = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month === 2 && isLeap(year)) return 29;
  return table[month - 1];
}

/** Ramène un jour demandé au dernier jour existant du mois (clamp documenté). */
export function clampDayToMonth(year: number, month: number, day: number): number {
  return Math.min(Math.max(1, day), daysInMonth(year, month));
}

function occurrenceFor(year: number, month: number, day: number): string {
  return `${year}-${pad(month)}-${pad(clampDayToMonth(year, month, day))}`;
}

function requestedDay(spec: RechargeSpec): number {
  return spec.dayOfMonth ?? parts(spec.firstDate)[2];
}

function requestedMonth(spec: RechargeSpec): number {
  return spec.monthOfYear ?? parts(spec.firstDate)[1];
}

/** Note lisible quand le jour demandé est inexistant ce mois-là (sinon null). */
export function dayClampNote(spec: RechargeSpec, year: number, month: number): string | null {
  const requested = requestedDay(spec);
  const clamped = clampDayToMonth(year, month, requested);
  if (clamped === requested) return null;
  return `Le jour ${requested} n’existe pas en ${MONTH_NAMES_FR[month - 1]} ${year} : `
    + `la recharge est ramenée au ${clamped}.`;
}

/**
 * Prochaine occurrence au plus tôt à `from` (et strictement après `after` si
 * fourni), honorant firstDate, la fin optionnelle et le clamp du jour.
 * Renvoie null si aucune occurrence n'est possible (passé la fin).
 */
export function nextOccurrence(spec: RechargeSpec, from: string, after?: string): string | null {
  const [fy] = parts(spec.firstDate);
  const day = requestedDay(spec);
  const month = requestedMonth(spec);
  const end = spec.endDate ?? null;
  const valid = (d: string) => d >= spec.firstDate
    && d >= from
    && (after === undefined || d > after)
    && (end === null || d <= end);

  if (spec.cadence === 'ONCE') {
    return valid(spec.firstDate) ? spec.firstDate : null;
  }

  if (spec.cadence === 'MONTHLY') {
    // Repart du mois de la borne de référence, avec une marge d'un mois pour
    // ne manquer aucune occurrence en début de mois.
    const base = maxDate(spec.firstDate, after !== undefined ? maxDate(from, addOneDay(after)) : from);
    let [y, m] = parts(base);
    if (m > 1) { m -= 1; } else { m = 12; y -= 1; }
    for (let i = 0; i < 1300; i++) {
      const cand = occurrenceFor(y, m, day);
      if (end !== null && cand > end) return null;
      if (valid(cand)) return cand;
      m += 1;
      if (m > 12) { m = 1; y += 1; }
    }
    return null;
  }

  // YEARLY
  let y = fy;
  const baseYear = Number(maxDate(spec.firstDate, from).slice(0, 4));
  if (baseYear > y) y = baseYear - 1;
  for (let i = 0; i < 200; i++) {
    const cand = occurrenceFor(y, month, day);
    if (end !== null && cand > end) return null;
    if (valid(cand)) return cand;
    y += 1;
  }
  return null;
}

/** Toutes les occurrences dans [start, end] (pour l'aperçu et l'historique). */
export function occurrencesBetween(spec: RechargeSpec, start: string, end: string): string[] {
  const out: string[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 2000; guard++) {
    const next = nextOccurrence(spec, start, cursor);
    if (next === null || next > end) break;
    out.push(next);
    cursor = next;
  }
  return out;
}

/** Vrai si `date` est exactement une occurrence du calendrier du programme. */
export function isOccurrenceDate(spec: RechargeSpec, date: string): boolean {
  return date >= spec.firstDate
    && (spec.endDate == null || date <= spec.endDate)
    && occurrencesBetween(spec, date, date).length === 1;
}

/** Vrai pour ONCE déjà entièrement passé avant `from` (activation impossible). */
export function isPastOnce(spec: RechargeSpec, from: string): boolean {
  return spec.cadence === 'ONCE' && spec.firstDate < from;
}

/** Signature stable du calendrier : sert à interdire une édition rétroactive. */
export function calendarSignature(spec: RechargeSpec): string {
  return [spec.cadence, spec.firstDate, spec.endDate ?? '', spec.dayOfMonth ?? '', spec.monthOfYear ?? ''].join('|');
}

/** Champs de calendrier modifiés entre deux versions (vide = seulement le contenu). */
export function calendarChanges(previous: RechargeSpec, next: RechargeSpec): string[] {
  const labels: Array<[keyof RechargeSpec, string]> = [
    ['cadence', 'la cadence'],
    ['firstDate', 'la première date'],
    ['endDate', 'la date de fin'],
    ['dayOfMonth', 'le jour du mois'],
    ['monthOfYear', 'le mois annuel'],
  ];
  return labels
    .filter(([key]) => (previous[key] ?? '') !== (next[key] ?? ''))
    .map(([, label]) => label);
}

/** Clé d'idempotence d'une écriture : (programme, occurrence, bénéficiaire). */
export function rechargeSourceKey(programId: string, occurrenceDate: string, userId: string): string {
  return `recharge:${programId}:${occurrenceDate}:${userId}`;
}

function maxDate(a: string, b: string): string {
  return a >= b ? a : b;
}

function addOneDay(iso: string): string {
  const [y, m, d] = parts(iso);
  const dim = daysInMonth(y, m);
  if (d < dim) return `${y}-${pad(m)}-${pad(d + 1)}`;
  if (m < 12) return `${y}-${pad(m + 1)}-01`;
  return `${y + 1}-01-01`;
}
