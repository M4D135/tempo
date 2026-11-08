// Contrôle manuel du catalogue embarqué contre l'Open Data officiel du
// ministère. Aucun appel réseau n'est effectué par l'application en production.

import {
  SCHOOL_HOLIDAY_ZONES,
  availableSchoolHolidayYears,
  officialSchoolHolidayPeriods,
  type SchoolHolidayPeriodSeed,
  type SchoolHolidayZone,
} from '../src/server/domain/school-holidays';

const API_URL = 'https://data.education.gouv.fr/api/explore/v2.1/catalog/datasets/fr-en-calendrier-scolaire/records';

const OFFICIAL_ZONE: Record<SchoolHolidayZone, string> = {
  A: 'Zone A',
  B: 'Zone B',
  C: 'Zone C',
  CORSE: 'Corse',
};

interface ApiRecord {
  description: string;
  start_date: string;
  end_date: string;
  population: string;
  annee_scolaire?: string;
  zones?: string;
}

interface ApiResponse {
  total_count: number;
  results: ApiRecord[];
}

interface OfficialPeriod extends SchoolHolidayPeriodSeed {
  startOnly: boolean;
}

function parisCivilDate(timestamp: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Paris',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(timestamp));
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function previousDay(date: string): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - 1);
  return value.toISOString().slice(0, 10);
}

function canonicalName(description: string): string | null {
  const normalized = description
    .toLocaleLowerCase('fr-FR')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[']/g, '’');
  if (normalized.includes('toussaint')) return 'Vacances de la Toussaint';
  if (normalized.includes('noel')) return 'Vacances de Noël';
  if (normalized.includes('hiver')) return 'Vacances d’hiver';
  if (normalized.includes('printemps')) return 'Vacances de printemps';
  if (normalized.includes('ascension')) return 'Pont de l’Ascension';
  if (normalized.includes('ete')) return 'Grandes vacances';
  return null;
}

function normalizeRecord(record: ApiRecord): OfficialPeriod | null {
  const name = canonicalName(record.description);
  if (!name) return null;
  const startDate = parisCivilDate(record.start_date);
  const exclusiveEnd = parisCivilDate(record.end_date);
  const startOnly = record.description.toLocaleLowerCase('fr-FR').startsWith('début des vacances');
  return {
    name,
    startDate,
    endDate: exclusiveEnd > startDate ? previousDay(exclusiveEnd) : startDate,
    startOnly,
  };
}

async function fetchJson(params: URLSearchParams): Promise<ApiResponse> {
  const response = await fetch(`${API_URL}?${params}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Open Data Éducation a répondu ${response.status}.`);
  }
  return response.json() as Promise<ApiResponse>;
}

async function officialPeriods(zone: SchoolHolidayZone, schoolYear: number): Promise<OfficialPeriod[]> {
  const params = new URLSearchParams({
    limit: '100',
    select: 'description,start_date,end_date,population',
    where: `annee_scolaire="${schoolYear}-${schoolYear + 1}" AND zones="${OFFICIAL_ZONE[zone]}"`,
    order_by: 'start_date',
  });
  const response = await fetchJson(params);
  const byName = new Map<string, OfficialPeriod>();
  for (const record of response.results) {
    // Pour l'été, la borne des élèves prime sur celle des enseignants.
    if (record.population !== '-' && !record.population.includes('Élèves')) continue;
    const period = normalizeRecord(record);
    if (period && !byName.has(period.name)) byName.set(period.name, period);
  }
  return [...byName.values()];
}

async function publishedYearsByZone(): Promise<Map<SchoolHolidayZone, number[]>> {
  const params = new URLSearchParams({
    limit: '100',
    select: 'annee_scolaire,zones',
    where: 'zones in ("Zone A","Zone B","Zone C","Corse")',
    group_by: 'annee_scolaire,zones',
    order_by: 'annee_scolaire,zones',
  });
  const response = await fetchJson(params);
  const zoneByLabel = new Map(Object.entries(OFFICIAL_ZONE).map(([zone, label]) => [label, zone as SchoolHolidayZone]));
  const result = new Map<SchoolHolidayZone, number[]>();
  for (const record of response.results) {
    const zone = record.zones ? zoneByLabel.get(record.zones) : undefined;
    const year = Number(record.annee_scolaire?.slice(0, 4));
    if (!zone || !Number.isInteger(year)) continue;
    result.set(zone, [...(result.get(zone) ?? []), year]);
  }
  return result;
}

async function main() {
  const failures: string[] = [];
  const published = await publishedYearsByZone();

  for (const { id: zone } of SCHOOL_HOLIDAY_ZONES) {
    const embeddedYears = availableSchoolHolidayYears(zone);
    const newestEmbedded = embeddedYears.at(-1) ?? 0;
    const newerOfficialYears = (published.get(zone) ?? []).filter((year) => year > newestEmbedded);
    if (newerOfficialYears.length > 0) {
      failures.push(`${OFFICIAL_ZONE[zone]} : année(s) officielle(s) non embarquée(s) ${newerOfficialYears.join(', ')}.`);
    }

    for (const schoolYear of embeddedYears) {
      if (!(published.get(zone) ?? []).includes(schoolYear)) continue;
      const official = await officialPeriods(zone, schoolYear);
      if (official.length === 0) continue;
      const embedded = new Map(officialSchoolHolidayPeriods(zone, schoolYear)
        .map((period) => [period.name, period]));

      for (const expected of official) {
        const actual = embedded.get(expected.name);
        if (!actual) {
          failures.push(`${OFFICIAL_ZONE[zone]} ${schoolYear}-${schoolYear + 1} : ${expected.name} absente.`);
          continue;
        }
        if (actual.startDate !== expected.startDate) {
          failures.push(`${OFFICIAL_ZONE[zone]} ${schoolYear}-${schoolYear + 1} : début de ${expected.name} ${actual.startDate}, officiel ${expected.startDate}.`);
        }
        if (!expected.startOnly && actual.endDate !== expected.endDate) {
          failures.push(`${OFFICIAL_ZONE[zone]} ${schoolYear}-${schoolYear + 1} : fin de ${expected.name} ${actual.endDate}, officielle ${expected.endDate}.`);
        }
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(`Catalogue scolaire à mettre à jour :\n- ${failures.join('\n- ')}`);
  }
  console.log('Catalogue scolaire cohérent avec les années disponibles dans l’Open Data officiel du ministère.');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
