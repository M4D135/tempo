import { tempo } from '@/server/tempo';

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

export function isFrenchHolidayZone(value: string): value is FrenchHolidayZone {
  return FRENCH_HOLIDAY_ZONES.some((zone) => zone.id === value);
}

export function frenchHolidayZoneLabel(zone: FrenchHolidayZone): string {
  return FRENCH_HOLIDAY_ZONES.find((candidate) => candidate.id === zone)?.label ?? zone;
}

export function validateHolidayYearRange(range: HolidayYearRange): string | null {
  if (!Number.isInteger(range.startYear) || !Number.isInteger(range.endYear)) {
    return 'Les années doivent être des nombres entiers.';
  }
  return tempo('holidayRangeError', range);
}

/**
 * Catalogue local déterministe, aligné sur les zones de calendrier.api.gouv.fr.
 * Aucun appel réseau n'intervient dans le calcul des congés.
 */
export function frenchHolidays(
  year: number,
  zone: FrenchHolidayZone = 'metropole',
): FrenchHoliday[] {
  return frenchHolidaysForYears({ startYear: year, endYear: year }, zone);
}

export function frenchHolidaysForYears(
  range: HolidayYearRange,
  zone: FrenchHolidayZone = 'metropole',
): FrenchHoliday[] {
  const error = validateHolidayYearRange(range);
  if (error) throw new RangeError(error);
  if (!isFrenchHolidayZone(zone)) throw new RangeError(`Zone française inconnue : ${String(zone)}.`);
  return tempo('frenchHolidays', [range, zone]);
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
  return tempo('planFrenchHolidaySync', [existing, expected, range]);
}
