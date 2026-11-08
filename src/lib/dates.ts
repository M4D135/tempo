// Dates civiles : représentées partout par des chaînes ISO "YYYY-MM-DD".
// Aucune conversion de fuseau implicite — une date de congé est une date,
// pas un instant. Les horodatages techniques restent des DateTime UTC.

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidISODate(s: string): boolean {
  if (!ISO_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  if (m < 1 || m > 12) return false;
  return d >= 1 && d <= daysInMonth(y, m);
}

export function assertISODate(s: string): string {
  if (!isValidISODate(s)) throw new Error(`Date civile invalide : ${s}`);
  return s;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Nombre de jours depuis l'époque Unix (arithmétique exacte, sans fuseau). */
export function toOrdinal(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
}

export function fromOrdinal(ordinal: number): string {
  const dt = new Date(ordinal * 86_400_000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDays(iso: string, days: number): string {
  return fromOrdinal(toOrdinal(iso) + days);
}

/** b - a en jours (positif si b est après a). */
export function diffDays(a: string, b: string): number {
  return toOrdinal(b) - toOrdinal(a);
}

/** Jour de semaine ISO-8601 : 1 = lundi … 7 = dimanche. */
export function isoWeekday(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  const js = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = dimanche
  return js === 0 ? 7 : js;
}

/** Tous les jours de start à end inclus. Lève si end < start. */
export function eachDay(start: string, end: string): string[] {
  const a = toOrdinal(start);
  const b = toOrdinal(end);
  if (b < a) throw new Error(`Période invalide : ${start} → ${end}`);
  const out: string[] = [];
  for (let o = a; o <= b; o++) out.push(fromOrdinal(o));
  return out;
}

/** Deux périodes [aStart, aEnd] et [bStart, bEnd] se chevauchent-elles ? */
export function rangesOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

// Un formateur par fuseau, réutilisé (constat P4) : en créer un à chaque appel
// coûtait l'essentiel du calcul des files de pointage. Seuls les fuseaux
// valides entrent dans le cache, dont la taille reste bornée par la liste IANA.
const civilDateFormatters = new Map<string, Intl.DateTimeFormat>();

/** Date du jour dans un fuseau donné (défaut Europe/Paris). */
export function todayISO(timezone = 'Europe/Paris', now = new Date()): string {
  let fmt = civilDateFormatters.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    });
    civilDateFormatters.set(timezone, fmt);
  }
  return fmt.format(now); // en-CA produit YYYY-MM-DD
}

/** Instant UTC correspondant au début d'une date civile dans un fuseau IANA.
 * Utile uniquement pour les modèles historiques stockés en DateTime (par
 * exemple les délégations) : les congés restent des chaînes civiles. */
export function civilDateStartInTimeZone(iso: string, timezone: string): Date {
  assertISODate(iso);
  const [year, month, day] = iso.split('-').map(Number) as [number, number, number];
  const target = Date.UTC(year, month - 1, day);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  let instant = target;
  // Deux passages absorbent les changements d'offset autour de la date
  // (heure d'été/hiver) sans dépendance ni fuseau du serveur.
  for (let iteration = 0; iteration < 3; iteration += 1) {
    const parts = Object.fromEntries(
      formatter.formatToParts(new Date(instant))
        .filter((part) => part.type !== 'literal')
        .map((part) => [part.type, Number(part.value)]),
    );
    const represented = Date.UTC(
      parts.year!, parts.month! - 1, parts.day!,
      parts.hour!, parts.minute!, parts.second!,
    );
    const correction = target - represented;
    instant += correction;
    if (correction === 0) break;
  }
  return new Date(instant);
}

/** Relit une borne DateTime historique comme date civile. Les anciennes
 * délégations étaient enregistrées à 00:00/23:59:59.999 UTC ; reconnaître ces
 * signatures évite de les décaler d'un jour pour les utilisateurs à l'ouest
 * de Greenwich, tout en affichant les nouvelles bornes dans leur fuseau. */
export function civilDateFromStoredBoundary(
  date: Date,
  timezone: string,
  boundary: 'start' | 'end',
): string {
  const legacyStart = boundary === 'start'
    && date.getUTCHours() === 0
    && date.getUTCMinutes() === 0
    && date.getUTCSeconds() === 0
    && date.getUTCMilliseconds() === 0;
  const legacyEnd = boundary === 'end'
    && date.getUTCHours() === 23
    && date.getUTCMinutes() === 59
    && date.getUTCSeconds() === 59
    && date.getUTCMilliseconds() === 999;
  return legacyStart || legacyEnd
    ? date.toISOString().slice(0, 10)
    : todayISO(timezone, date);
}

export function startOfYear(iso: string): string {
  return `${iso.slice(0, 4)}-01-01`;
}

export function endOfYear(iso: string): string {
  return `${iso.slice(0, 4)}-12-31`;
}

export function yearOf(iso: string): number {
  return Number(iso.slice(0, 4));
}

// ── Formatage français ──────────────────────────────────────────────────────

const FR_LONG = new Intl.DateTimeFormat('fr-FR', {
  timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
});
const FR_MEDIUM = new Intl.DateTimeFormat('fr-FR', {
  timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric',
});
const FR_SHORT = new Intl.DateTimeFormat('fr-FR', {
  timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric',
});
const FR_DAY_MONTH = new Intl.DateTimeFormat('fr-FR', {
  timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short',
});

function toUTCDate(iso: string): Date {
  return new Date(`${iso}T00:00:00Z`);
}

export function formatLongFr(iso: string): string {
  return FR_LONG.format(toUTCDate(iso));
}
export function formatMediumFr(iso: string): string {
  return FR_MEDIUM.format(toUTCDate(iso));
}
export function formatShortFr(iso: string): string {
  return FR_SHORT.format(toUTCDate(iso));
}
export function formatDayMonthFr(iso: string): string {
  return FR_DAY_MONTH.format(toUTCDate(iso));
}

/** « du 3 au 7 mars 2026 », « le 3 mars 2026 » */
export function formatRangeFr(start: string, end: string): string {
  if (start === end) return `le ${formatMediumFr(start)}`;
  return `du ${formatMediumFr(start)} au ${formatMediumFr(end)}`;
}

/** Quantité de jours en français : 1, 1,5, 2… */
export function formatDaysFr(quantity: number): string {
  const s = quantity.toLocaleString('fr-FR', { maximumFractionDigits: 1 });
  return `${s} jour${quantity >= 2 ? 's' : ''}`;
}

// ── Jours fériés français ───────────────────────────────────────────────────

/** Dimanche de Pâques (algorithme de Gauss / Meeus-Butcher). */
export function easterSunday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
