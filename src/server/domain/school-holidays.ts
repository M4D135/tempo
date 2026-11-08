// Vacances scolaires françaises — catalogue officiel embarqué (zones A, B, C,
// Corse). Sources primaires : arrêtés publiés sur Légifrance, jeu de données
// du ministère et calendrier du rectorat de Corse, vérifiés le 26 août 2026.
// Les bornes sont des dates civiles inclusives : jour de départ officiel à
// jour précédant la reprise. Si la rentrée suivante n'est pas encore publiée,
// l'été est provisoirement borné au 31 août puis corrigé par la prochaine
// mise à jour du catalogue.

import { isValidISODate } from '@/lib/dates';

export const SCHOOL_HOLIDAY_ZONES = [
  { id: 'A', label: 'Zone A' },
  { id: 'B', label: 'Zone B' },
  { id: 'C', label: 'Zone C' },
  { id: 'CORSE', label: 'Corse' },
] as const;

export type SchoolHolidayZone = (typeof SCHOOL_HOLIDAY_ZONES)[number]['id'];

export function isSchoolHolidayZone(value: unknown): value is SchoolHolidayZone {
  return typeof value === 'string'
    && SCHOOL_HOLIDAY_ZONES.some((zone) => zone.id === value);
}

export function schoolHolidayZoneLabel(zone: SchoolHolidayZone): string {
  return SCHOOL_HOLIDAY_ZONES.find((candidate) => candidate.id === zone)?.label ?? zone;
}

export interface SchoolHolidayPeriodSeed {
  name: string;
  startDate: string;
  endDate: string;
}

export interface SchoolHolidayCatalogSource {
  label: string;
  url: string;
  checkedOn: string;
}

interface SchoolHolidayCatalogEntry {
  periods: readonly SchoolHolidayPeriodSeed[];
  source: SchoolHolidayCatalogSource;
  /** La rentrée suivante n'est pas encore publiée : fin d'été conventionnelle. */
  provisionalSummerEnd?: boolean;
}

const SOURCE_2025_2026_NATIONAL: SchoolHolidayCatalogSource = {
  label: 'Arrêté du 7 décembre 2022 — année scolaire 2025-2026',
  url: 'https://www.legifrance.gouv.fr/loda/id/JORFTEXT000046704476/',
  checkedOn: '2026-08-26',
};

const SOURCE_2025_2026_CORSE: SchoolHolidayCatalogSource = {
  label: 'Ministère de l’Éducation nationale — calendrier 2025-2026, Corse',
  url: 'https://www.education.gouv.fr/calendrier-scolaire-toutes-les-dates-des-cours-et-des-vacances-100148?annee=308',
  checkedOn: '2026-08-26',
};

const SOURCE_2026_2027_NATIONAL: SchoolHolidayCatalogSource = {
  label: 'Arrêté du 22 octobre 2025 — année scolaire 2026-2027',
  url: 'https://www.legifrance.gouv.fr/loda/id/JORFTEXT000052416058/',
  checkedOn: '2026-08-26',
};

const SOURCE_2026_2027_CORSE: SchoolHolidayCatalogSource = {
  label: 'Académie de Corse — calendrier scolaire 2026-2027',
  url: 'https://www.ac-corse.fr/calendrier-scolaire-122048',
  checkedOn: '2026-08-26',
};

const SOURCE_2027_2028_NATIONAL: SchoolHolidayCatalogSource = {
  label: 'Arrêté du 21 juillet 2026 — année scolaire 2027-2028',
  url: 'https://www.legifrance.gouv.fr/loda/id/JORFTEXT000054457294/',
  checkedOn: '2026-08-26',
};

// ── Année scolaire 2025-2026 ────────────────────────────────────────────────
// Toussaint et Noël sont identiques pour toutes les zones ; hiver et printemps
// tournent A → B → C. Le pont de l'Ascension suit les fermetures publiées
// dans le jeu de données officiel du ministère.
const SCHOOL_YEAR_2025_2026: Record<SchoolHolidayZone, readonly SchoolHolidayPeriodSeed[]> = {
  A: [
    { name: 'Vacances de la Toussaint', startDate: '2025-10-18', endDate: '2025-11-02' },
    { name: 'Vacances de Noël', startDate: '2025-12-20', endDate: '2026-01-04' },
    { name: 'Vacances d’hiver', startDate: '2026-02-07', endDate: '2026-02-22' },
    { name: 'Vacances de printemps', startDate: '2026-04-04', endDate: '2026-04-19' },
    { name: 'Pont de l’Ascension', startDate: '2026-05-14', endDate: '2026-05-17' },
    { name: 'Grandes vacances', startDate: '2026-07-04', endDate: '2026-08-31' },
  ],
  B: [
    { name: 'Vacances de la Toussaint', startDate: '2025-10-18', endDate: '2025-11-02' },
    { name: 'Vacances de Noël', startDate: '2025-12-20', endDate: '2026-01-04' },
    { name: 'Vacances d’hiver', startDate: '2026-02-14', endDate: '2026-03-01' },
    { name: 'Vacances de printemps', startDate: '2026-04-11', endDate: '2026-04-26' },
    { name: 'Pont de l’Ascension', startDate: '2026-05-14', endDate: '2026-05-17' },
    { name: 'Grandes vacances', startDate: '2026-07-04', endDate: '2026-08-31' },
  ],
  C: [
    { name: 'Vacances de la Toussaint', startDate: '2025-10-18', endDate: '2025-11-02' },
    { name: 'Vacances de Noël', startDate: '2025-12-20', endDate: '2026-01-04' },
    { name: 'Vacances d’hiver', startDate: '2026-02-21', endDate: '2026-03-08' },
    { name: 'Vacances de printemps', startDate: '2026-04-18', endDate: '2026-05-03' },
    { name: 'Pont de l’Ascension', startDate: '2026-05-14', endDate: '2026-05-17' },
    { name: 'Grandes vacances', startDate: '2026-07-04', endDate: '2026-08-31' },
  ],
  CORSE: [
    { name: 'Vacances de la Toussaint', startDate: '2025-10-18', endDate: '2025-11-02' },
    { name: 'Vacances de Noël', startDate: '2025-12-20', endDate: '2026-01-04' },
    { name: 'Vacances d’hiver', startDate: '2026-02-14', endDate: '2026-03-01' },
    { name: 'Vacances de printemps', startDate: '2026-04-11', endDate: '2026-04-26' },
    { name: 'Pont de l’Ascension', startDate: '2026-05-15', endDate: '2026-05-15' },
    { name: 'Grandes vacances', startDate: '2026-07-04', endDate: '2026-09-02' },
  ],
};

// ── Année scolaire 2026-2027 ────────────────────────────────────────────────
// Rotation C → A → B ; la Corse rejoint les dates de la zone A avec une
// rentrée décalée (jeudi 3 septembre 2026).
const SCHOOL_YEAR_2026_2027: Record<SchoolHolidayZone, SchoolHolidayPeriodSeed[]> = {
  A: [
    { name: 'Vacances de la Toussaint', startDate: '2026-10-17', endDate: '2026-11-01' },
    { name: 'Vacances de Noël', startDate: '2026-12-19', endDate: '2027-01-03' },
    { name: 'Vacances d’hiver', startDate: '2027-02-13', endDate: '2027-02-28' },
    { name: 'Vacances de printemps', startDate: '2027-04-10', endDate: '2027-04-25' },
    { name: 'Pont de l’Ascension', startDate: '2027-05-07', endDate: '2027-05-07' },
    { name: 'Grandes vacances', startDate: '2027-07-03', endDate: '2027-09-01' },
  ],
  B: [
    { name: 'Vacances de la Toussaint', startDate: '2026-10-17', endDate: '2026-11-01' },
    { name: 'Vacances de Noël', startDate: '2026-12-19', endDate: '2027-01-03' },
    { name: 'Vacances d’hiver', startDate: '2027-02-20', endDate: '2027-03-07' },
    { name: 'Vacances de printemps', startDate: '2027-04-17', endDate: '2027-05-02' },
    { name: 'Pont de l’Ascension', startDate: '2027-05-07', endDate: '2027-05-07' },
    { name: 'Grandes vacances', startDate: '2027-07-03', endDate: '2027-09-01' },
  ],
  C: [
    { name: 'Vacances de la Toussaint', startDate: '2026-10-17', endDate: '2026-11-01' },
    { name: 'Vacances de Noël', startDate: '2026-12-19', endDate: '2027-01-03' },
    { name: 'Vacances d’hiver', startDate: '2027-02-06', endDate: '2027-02-21' },
    { name: 'Vacances de printemps', startDate: '2027-04-03', endDate: '2027-04-18' },
    { name: 'Pont de l’Ascension', startDate: '2027-05-07', endDate: '2027-05-07' },
    { name: 'Grandes vacances', startDate: '2027-07-03', endDate: '2027-09-01' },
  ],
  CORSE: [
    { name: 'Vacances de la Toussaint', startDate: '2026-10-17', endDate: '2026-11-01' },
    { name: 'Vacances de Noël', startDate: '2026-12-19', endDate: '2027-01-03' },
    { name: 'Vacances d’hiver', startDate: '2027-02-13', endDate: '2027-02-28' },
    { name: 'Vacances de printemps', startDate: '2027-04-10', endDate: '2027-04-25' },
    { name: 'Pont de l’Ascension', startDate: '2027-05-07', endDate: '2027-05-09' },
    { name: 'Grandes vacances', startDate: '2027-07-03', endDate: '2027-08-31' },
  ],
};

// ── Année scolaire 2027-2028 ───────────────────────────────────────
// Calendrier national publié au JORF du 23 juillet 2026. La Corse relève
// d'une adaptation rectorale distincte, qui n'est pas encore publiée.
const SCHOOL_YEAR_2027_2028: Record<'A' | 'B' | 'C', readonly SchoolHolidayPeriodSeed[]> = {
  A: [
    { name: 'Vacances de la Toussaint', startDate: '2027-10-23', endDate: '2027-11-07' },
    { name: 'Vacances de Noël', startDate: '2027-12-18', endDate: '2028-01-02' },
    { name: 'Vacances d’hiver', startDate: '2028-02-19', endDate: '2028-03-05' },
    { name: 'Vacances de printemps', startDate: '2028-04-22', endDate: '2028-05-08' },
    { name: 'Pont de l’Ascension', startDate: '2028-05-26', endDate: '2028-05-27' },
    { name: 'Grandes vacances', startDate: '2028-07-04', endDate: '2028-08-31' },
  ],
  B: [
    { name: 'Vacances de la Toussaint', startDate: '2027-10-23', endDate: '2027-11-07' },
    { name: 'Vacances de Noël', startDate: '2027-12-18', endDate: '2028-01-02' },
    { name: 'Vacances d’hiver', startDate: '2028-02-05', endDate: '2028-02-20' },
    { name: 'Vacances de printemps', startDate: '2028-04-08', endDate: '2028-04-23' },
    { name: 'Pont de l’Ascension', startDate: '2028-05-26', endDate: '2028-05-27' },
    { name: 'Grandes vacances', startDate: '2028-07-04', endDate: '2028-08-31' },
  ],
  C: [
    { name: 'Vacances de la Toussaint', startDate: '2027-10-23', endDate: '2027-11-07' },
    { name: 'Vacances de Noël', startDate: '2027-12-18', endDate: '2028-01-02' },
    { name: 'Vacances d’hiver', startDate: '2028-02-12', endDate: '2028-02-27' },
    { name: 'Vacances de printemps', startDate: '2028-04-15', endDate: '2028-05-01' },
    { name: 'Pont de l’Ascension', startDate: '2028-05-26', endDate: '2028-05-27' },
    { name: 'Grandes vacances', startDate: '2028-07-04', endDate: '2028-08-31' },
  ],
};

const OFFICIAL_SCHOOL_HOLIDAYS: Record<number, Partial<Record<SchoolHolidayZone, SchoolHolidayCatalogEntry>>> = {
  2025: {
    A: { periods: SCHOOL_YEAR_2025_2026.A, source: SOURCE_2025_2026_NATIONAL },
    B: { periods: SCHOOL_YEAR_2025_2026.B, source: SOURCE_2025_2026_NATIONAL },
    C: { periods: SCHOOL_YEAR_2025_2026.C, source: SOURCE_2025_2026_NATIONAL },
    CORSE: { periods: SCHOOL_YEAR_2025_2026.CORSE, source: SOURCE_2025_2026_CORSE },
  },
  2026: {
    A: { periods: SCHOOL_YEAR_2026_2027.A, source: SOURCE_2026_2027_NATIONAL },
    B: { periods: SCHOOL_YEAR_2026_2027.B, source: SOURCE_2026_2027_NATIONAL },
    C: { periods: SCHOOL_YEAR_2026_2027.C, source: SOURCE_2026_2027_NATIONAL },
    CORSE: {
      periods: SCHOOL_YEAR_2026_2027.CORSE,
      source: SOURCE_2026_2027_CORSE,
      provisionalSummerEnd: true,
    },
  },
  2027: {
    A: {
      periods: SCHOOL_YEAR_2027_2028.A,
      source: SOURCE_2027_2028_NATIONAL,
      provisionalSummerEnd: true,
    },
    B: {
      periods: SCHOOL_YEAR_2027_2028.B,
      source: SOURCE_2027_2028_NATIONAL,
      provisionalSummerEnd: true,
    },
    C: {
      periods: SCHOOL_YEAR_2027_2028.C,
      source: SOURCE_2027_2028_NATIONAL,
      provisionalSummerEnd: true,
    },
  },
};

/**
 * Périodes officielles d'une année scolaire (l'année de la rentrée) pour une
 * zone. Tableau vide si le calendrier officiel n'est pas encore embarqué.
 */
export function officialSchoolHolidayPeriods(
  zone: SchoolHolidayZone,
  schoolYear: number,
): SchoolHolidayPeriodSeed[] {
  return (OFFICIAL_SCHOOL_HOLIDAYS[schoolYear]?.[zone]?.periods ?? [])
    .map((period) => ({ ...period }));
}

/** Années scolaires officielles disponibles pour une zone. */
export function availableSchoolHolidayYears(zone: SchoolHolidayZone): number[] {
  return Object.keys(OFFICIAL_SCHOOL_HOLIDAYS)
    .map(Number)
    .filter((year) => (OFFICIAL_SCHOOL_HOLIDAYS[year]?.[zone]?.periods.length ?? 0) > 0)
    .sort((left, right) => left - right);
}

export interface SchoolHolidayCatalogStatus {
  /** Année scolaire à préparer à la date de référence (bascule le 1er juillet). */
  targetSchoolYear: number;
  latestAvailableYear: number | null;
  targetAvailable: boolean;
  nextAvailable: boolean;
  provisionalSummerEnd: boolean;
  source: SchoolHolidayCatalogSource | null;
}

/**
 * État de fraîcheur exploitable par l'administration. La bascule en juillet
 * laisse deux mois pour charger le nouveau calendrier avant la rentrée.
 */
export function schoolHolidayCatalogStatus(
  zone: SchoolHolidayZone,
  referenceDate: string,
): SchoolHolidayCatalogStatus {
  if (!isValidISODate(referenceDate)) {
    throw new RangeError('Date de référence invalide pour le catalogue scolaire.');
  }
  const year = Number(referenceDate.slice(0, 4));
  const month = Number(referenceDate.slice(5, 7));
  const targetSchoolYear = month >= 7 ? year : year - 1;
  const years = availableSchoolHolidayYears(zone);
  const entry = OFFICIAL_SCHOOL_HOLIDAYS[targetSchoolYear]?.[zone];
  const lastEntry = years.length > 0
    ? OFFICIAL_SCHOOL_HOLIDAYS[years[years.length - 1]]?.[zone]
    : undefined;
  return {
    targetSchoolYear,
    latestAvailableYear: years.at(-1) ?? null,
    targetAvailable: Boolean(entry),
    nextAvailable: Boolean(OFFICIAL_SCHOOL_HOLIDAYS[targetSchoolYear + 1]?.[zone]),
    provisionalSummerEnd: entry?.provisionalSummerEnd ?? false,
    source: entry?.source ? { ...entry.source } : lastEntry?.source ? { ...lastEntry.source } : null,
  };
}

export function validateSchoolHolidayPeriod(input: {
  name: string;
  startDate: string;
  endDate: string;
}): string | null {
  if (!input.name.trim() || input.name.trim().length > 80) {
    return 'Nom de période requis (80 caractères maximum).';
  }
  if (!isValidISODate(input.startDate) || !isValidISODate(input.endDate)) {
    return 'Dates invalides (format attendu AAAA-MM-JJ).';
  }
  if (input.endDate < input.startDate) {
    return 'La fin de la période doit suivre son début.';
  }
  return null;
}

export interface SchoolHolidayPeriodLike {
  name: string;
  startDate: string;
  endDate: string;
}

/** Périodes couvrant une fenêtre civile, bornées à cette fenêtre. */
export function schoolHolidayPeriodsInWindow<T extends SchoolHolidayPeriodLike>(
  periods: readonly T[],
  window: { start: string; end: string },
): Array<T & { clippedStart: string; clippedEnd: string }> {
  return periods
    .filter((period) => period.startDate <= window.end && period.endDate >= window.start)
    .map((period) => ({
      ...period,
      clippedStart: period.startDate > window.start ? period.startDate : window.start,
      clippedEnd: period.endDate < window.end ? period.endDate : window.end,
    }));
}

/** Jours de vacances scolaires d'une fenêtre, indexés par date civile. */
export function schoolHolidayDaysInWindow(
  periods: readonly SchoolHolidayPeriodLike[],
  window: { start: string; end: string },
): Map<string, string> {
  const days = new Map<string, string>();
  for (const period of schoolHolidayPeriodsInWindow(periods, window)) {
    const cursor = period.clippedStart;
    for (
      let date = cursor;
      date <= period.clippedEnd;
      date = nextDay(date)
    ) {
      if (!days.has(date)) days.set(date, period.name);
    }
  }
  return days;
}

function nextDay(date: string): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + 1);
  return parsed.toISOString().slice(0, 10);
}
