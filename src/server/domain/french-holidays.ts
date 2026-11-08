import { addDays, easterSunday } from '@/lib/dates';

export const MIN_FRENCH_HOLIDAY_YEAR = 2000;
export const MAX_FRENCH_HOLIDAY_YEAR = 2100;
export const MAX_FRENCH_HOLIDAY_SPAN = 5;

export const FRENCH_HOLIDAY_ZONES = [
  { id: 'metropole', label: 'Métropole' },
  { id: 'alsace-moselle', label: 'Alsace-Moselle' },
  { id: 'guadeloupe', label: 'Guadeloupe' },
  { id: 'guyane', label: 'Guyane' },
  { id: 'la-reunion', label: 'La Réunion' },
  { id: 'martinique', label: 'Martinique' },
  { id: 'mayotte', label: 'Mayotte' },
  { id: 'nouvelle-caledonie', label: 'Nouvelle-Calédonie' },
  { id: 'polynesie-francaise', label: 'Polynésie française' },
  { id: 'saint-barthelemy', label: 'Saint-Barthélemy' },
  { id: 'saint-martin', label: 'Saint-Martin' },
  { id: 'saint-pierre-et-miquelon', label: 'Saint-Pierre-et-Miquelon' },
  { id: 'wallis-et-futuna', label: 'Wallis-et-Futuna' },
] as const;

export type FrenchHolidayZone = (typeof FRENCH_HOLIDAY_ZONES)[number]['id'];

export interface FrenchHoliday {
  date: string;
  name: string;
}

export interface HolidayYearRange {
  startYear: number;
  endYear: number;
}

export type PersistedHolidaySource = 'MANUAL' | 'OFFICIAL_FR' | 'IMPORT';

export interface ExistingHoliday {
  id: string;
  date: string;
  name: string;
  source: PersistedHolidaySource;
}

export interface HolidaySyncPlan {
  create: FrenchHoliday[];
  update: Array<{ id: string; date: string; name: string }>;
  remove: ExistingHoliday[];
  unchanged: ExistingHoliday[];
  conflicts: ExistingHoliday[];
}

const ABOLITION_DATES: Partial<Record<FrenchHolidayZone, string>> = {
  guadeloupe: '05-27',
  guyane: '06-10',
  'la-reunion': '12-20',
  martinique: '05-22',
  mayotte: '04-27',
  'saint-barthelemy': '10-09',
  'saint-martin': '05-28',
};

const LEGACY_NAMES_BY_MONTH_DAY: Record<string, Set<string>> = {
  '01-01': new Set(['jour de l an']),
  '05-01': new Set(['fete du travail']),
  '05-08': new Set(['victoire 1945']),
  '07-14': new Set(['fete nationale']),
  '11-11': new Set(['armistice 1918']),
  '12-25': new Set(['noel']),
};

function normalizeHolidayName(name: string): string {
  return name
    .trim()
    .toLocaleLowerCase('fr-FR')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’']/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function isFrenchHolidayZone(value: string): value is FrenchHolidayZone {
  return FRENCH_HOLIDAY_ZONES.some((zone) => zone.id === value);
}

export function frenchHolidayZoneLabel(zone: FrenchHolidayZone): string {
  return FRENCH_HOLIDAY_ZONES.find((candidate) => candidate.id === zone)?.label ?? zone;
}

export function validateHolidayYearRange(range: HolidayYearRange): string | null {
  const { startYear, endYear } = range;
  if (!Number.isInteger(startYear) || !Number.isInteger(endYear)) {
    return 'Les années doivent être des nombres entiers.';
  }
  if (startYear < MIN_FRENCH_HOLIDAY_YEAR || endYear > MAX_FRENCH_HOLIDAY_YEAR) {
    return `La période doit être comprise entre ${MIN_FRENCH_HOLIDAY_YEAR} et ${MAX_FRENCH_HOLIDAY_YEAR}.`;
  }
  if (endYear < startYear) return 'L’année de fin doit suivre l’année de début.';
  if (endYear - startYear + 1 > MAX_FRENCH_HOLIDAY_SPAN) {
    return `La génération est limitée à ${MAX_FRENCH_HOLIDAY_SPAN} années à la fois.`;
  }
  return null;
}

/**
 * Catalogue local déterministe, aligné sur les zones de calendrier.api.gouv.fr.
 * Aucun appel réseau n'intervient dans le calcul des congés.
 */
export function frenchHolidays(
  year: number,
  zone: FrenchHolidayZone = 'metropole',
): FrenchHoliday[] {
  const rangeError = validateHolidayYearRange({ startYear: year, endYear: year });
  if (rangeError) throw new RangeError(rangeError);
  if (!isFrenchHolidayZone(zone)) {
    throw new RangeError(`Zone française inconnue : ${String(zone)}.`);
  }

  const easter = easterSunday(year);
  const holidays: FrenchHoliday[] = [
    { date: `${year}-01-01`, name: '1er janvier' },
    { date: addDays(easter, 1), name: 'Lundi de Pâques' },
    { date: `${year}-05-01`, name: '1er mai' },
    { date: `${year}-05-08`, name: '8 mai' },
    { date: addDays(easter, 39), name: 'Ascension' },
    { date: addDays(easter, 50), name: 'Lundi de Pentecôte' },
    { date: `${year}-07-14`, name: '14 juillet' },
    { date: `${year}-08-15`, name: 'Assomption' },
    { date: `${year}-11-01`, name: 'Toussaint' },
    { date: `${year}-11-11`, name: '11 novembre' },
    { date: `${year}-12-25`, name: 'Jour de Noël' },
  ];

  if (zone === 'alsace-moselle') {
    holidays.push(
      { date: addDays(easter, -2), name: 'Vendredi saint' },
      { date: `${year}-12-26`, name: '2ème jour de Noël' },
    );
  }

  const abolitionDate = ABOLITION_DATES[zone];
  if (abolitionDate) {
    holidays.push({
      date: `${year}-${abolitionDate}`,
      name: 'Abolition de l’esclavage',
    });
  }

  return holidays.sort((a, b) => a.date.localeCompare(b.date));
}

export function frenchHolidaysForYears(
  range: HolidayYearRange,
  zone: FrenchHolidayZone = 'metropole',
): FrenchHoliday[] {
  const error = validateHolidayYearRange(range);
  if (error) throw new RangeError(error);

  const result: FrenchHoliday[] = [];
  for (let year = range.startYear; year <= range.endYear; year++) {
    result.push(...frenchHolidays(year, zone));
  }
  return result;
}

function officialLikeDates(range: HolidayYearRange): Map<string, Set<string>> {
  const known = new Map<string, Set<string>>();
  for (const zone of FRENCH_HOLIDAY_ZONES) {
    for (const holiday of frenchHolidaysForYears(range, zone.id)) {
      const names = known.get(holiday.date) ?? new Set<string>();
      names.add(normalizeHolidayName(holiday.name));
      known.set(holiday.date, names);
    }
  }
  return known;
}

/**
 * Produit un plan sans I/O. Les ajouts manuels/importés ne sont jamais écrasés :
 * une collision est remontée à l'administrateur avant toute mutation.
 */
export function planFrenchHolidaySync(
  existing: ExistingHoliday[],
  expected: FrenchHoliday[],
  range: HolidayYearRange,
): HolidaySyncPlan {
  const plan: HolidaySyncPlan = {
    create: [],
    update: [],
    remove: [],
    unchanged: [],
    conflicts: [],
  };
  const existingByDate = new Map(existing.map((holiday) => [holiday.date, holiday]));
  const expectedDates = new Set(expected.map((holiday) => holiday.date));
  const knownByDate = officialLikeDates(range);

  const isLegacyOfficial = (holiday: ExistingHoliday): boolean => {
    const normalizedName = normalizeHolidayName(holiday.name);
    return (knownByDate.get(holiday.date)?.has(normalizedName) ?? false)
      || (LEGACY_NAMES_BY_MONTH_DAY[holiday.date.slice(5)]?.has(normalizedName) ?? false);
  };

  for (const holiday of expected) {
    const current = existingByDate.get(holiday.date);
    if (!current) {
      plan.create.push(holiday);
      continue;
    }

    const normalizedCurrent = normalizeHolidayName(current.name);
    const normalizedExpected = normalizeHolidayName(holiday.name);
    if (current.source === 'OFFICIAL_FR' || (
      current.source === 'MANUAL' && isLegacyOfficial(current)
    )) {
      if (normalizedCurrent !== normalizedExpected || current.source !== 'OFFICIAL_FR') {
        plan.update.push({ id: current.id, date: current.date, name: holiday.name });
      } else {
        plan.unchanged.push(current);
      }
      continue;
    }

    if (normalizedCurrent === normalizedExpected) {
      plan.unchanged.push(current);
    } else {
      plan.conflicts.push(current);
    }
  }

  for (const holiday of existing) {
    if (expectedDates.has(holiday.date)) continue;
    if (holiday.source === 'OFFICIAL_FR' || (
      holiday.source === 'MANUAL' && isLegacyOfficial(holiday)
    )) {
      plan.remove.push(holiday);
    }
  }

  return plan;
}
