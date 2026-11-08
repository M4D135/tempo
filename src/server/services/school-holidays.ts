import { getFeatureState } from './feature-configuration';
// Vacances scolaires : réglages et périodes par organisation. La zone (A, B,
// C, Corse) active le module ; le générateur officiel crée les périodes de
// l'année scolaire choisie, idempotent par (nom, date de début).

import { db } from '@/server/db';
import { checkPermission } from '@/server/acl/engine';
import { audit } from '@/server/services/audit';
import { DomainError, forbidden, notFound } from '@/server/services/errors';
import type { Prisma } from '@/generated/prisma/client';
import {
  availableSchoolHolidayYears,
  isSchoolHolidayZone,
  officialSchoolHolidayPeriods,
  validateSchoolHolidayPeriod,
  type SchoolHolidayPeriodSeed,
  type SchoolHolidayZone,
} from '@/server/domain/school-holidays';

type SchoolHolidayActor = { id: string; organizationId: string };
type SchoolHolidayTx = Prisma.TransactionClient;

interface OfficialSchoolHolidaySyncCounts {
  created: number;
  updated: number;
  unchanged: number;
  removed: number;
}

export interface SchoolHolidayPeriodRow {
  id: string;
  name: string;
  zone: string;
  startDate: string;
  endDate: string;
  source: string;
}

async function requireHolidayManager(actor: SchoolHolidayActor) {
  if (!(await checkPermission(actor.id, 'holiday.manage'))) {
    throw forbidden('Gérer les jours fériés et vacances scolaires est réservé à l’administration.');
  }
}

export async function getSchoolHolidaysSettings(actor: SchoolHolidayActor): Promise<{
  zone: SchoolHolidayZone | null;
  periods: SchoolHolidayPeriodRow[];
}> {
  const organization = await db.organization.findUnique({
    where: { id: actor.organizationId },
    select: { schoolHolidaysZone: true },
  });
  const zone = organization?.schoolHolidaysZone ?? null;
  const periods = isSchoolHolidayZone(zone)
    ? await db.schoolHolidayPeriod.findMany({
        where: { organizationId: actor.organizationId, zone },
        orderBy: [{ startDate: 'asc' }],
        select: {
          id: true, name: true, zone: true, startDate: true, endDate: true, source: true,
        },
      })
    : [];
  return {
    zone: isSchoolHolidayZone(zone) ? zone : null,
    periods,
  };
}

/** Périodes visibles dans une fenêtre civile (lecture calendrier). */
export async function listSchoolHolidayPeriodsInWindow(
  organizationId: string,
  window: { start: string; end: string },
): Promise<SchoolHolidayPeriodRow[]> {
  if (!(await getFeatureState(organizationId)).enabled.school_holidays) return [];
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { schoolHolidaysZone: true },
  });
  if (!isSchoolHolidayZone(organization?.schoolHolidaysZone)) return [];
  return db.schoolHolidayPeriod.findMany({
    where: {
      organizationId,
      zone: organization.schoolHolidaysZone,
      startDate: { lte: window.end },
      endDate: { gte: window.start },
    },
    orderBy: { startDate: 'asc' },
    select: {
      id: true, name: true, zone: true, startDate: true, endDate: true, source: true,
    },
  });
}

export async function setSchoolHolidaysZone(
  actor: SchoolHolidayActor,
  zone: SchoolHolidayZone | null,
): Promise<void> {
  await requireHolidayManager(actor);
  const before = await db.organization.findUnique({
    where: { id: actor.organizationId },
    select: { schoolHolidaysZone: true },
  });
  if (!before) throw notFound('Organisation');
  await db.$transaction(async (tx) => {
    await tx.organization.update({
      where: { id: actor.organizationId },
      data: { schoolHolidaysZone: zone },
    });
    const sync = zone
      ? await syncOfficialCatalogForOrganization(tx, actor.organizationId, zone)
      : null;
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'school_holidays.zone',
      subjectType: 'organization',
      subjectId: actor.organizationId,
      data: {
        before: before.schoolHolidaysZone,
        after: zone,
        sync: sync ? { ...sync } : null,
      },
    }, tx);
  });
}

async function syncOfficialCatalogForOrganization(
  tx: SchoolHolidayTx,
  organizationId: string,
  zone: SchoolHolidayZone,
): Promise<OfficialSchoolHolidaySyncCounts> {
  const counts: OfficialSchoolHolidaySyncCounts = {
    created: 0,
    updated: 0,
    unchanged: 0,
    removed: 0,
  };

  const obsoleteZone = await tx.schoolHolidayPeriod.deleteMany({
    where: {
      organizationId,
      source: 'official_fr',
      zone: { not: zone },
    },
  });
  counts.removed += obsoleteZone.count;

  for (const schoolYear of availableSchoolHolidayYears(zone)) {
    const seeds = officialSchoolHolidayPeriods(zone, schoolYear);
    const seedKeys = new Set(seeds.map((seed) => `${seed.name}\u0000${seed.startDate}`));
    const officialRows = await tx.schoolHolidayPeriod.findMany({
      where: {
        organizationId,
        zone,
        source: 'official_fr',
        startDate: {
          // Une année scolaire est attribuée par la date de début de période :
          // septembre N à août N+1. Cela évite que les grandes vacances de
          // juillet soient aussi considérées comme appartenant à N+1.
          gte: `${schoolYear}-09-01`,
          lte: `${schoolYear + 1}-08-31`,
        },
      },
      select: { id: true, name: true, startDate: true },
    });
    const staleIds = officialRows
      .filter((row) => !seedKeys.has(`${row.name}\u0000${row.startDate}`))
      .map((row) => row.id);
    if (staleIds.length > 0) {
      const stale = await tx.schoolHolidayPeriod.deleteMany({
        where: { id: { in: staleIds }, organizationId },
      });
      counts.removed += stale.count;
    }

    for (const seed of seeds) {
      const existing = await tx.schoolHolidayPeriod.findUnique({
        where: {
          organizationId_name_startDate: {
            organizationId,
            name: seed.name,
            startDate: seed.startDate,
          },
        },
        select: { id: true, endDate: true, zone: true, source: true },
      });
      if (!existing) {
        await tx.schoolHolidayPeriod.create({
          data: {
            organizationId,
            name: seed.name,
            zone,
            startDate: seed.startDate,
            endDate: seed.endDate,
            source: 'official_fr',
          },
        });
        counts.created += 1;
      } else if (existing.source !== 'official_fr') {
        // Une période manuelle portant la même clé est un choix administrateur :
        // la synchronisation automatique ne l'écrase jamais.
        counts.unchanged += 1;
      } else if (existing.endDate !== seed.endDate || existing.zone !== zone) {
        await tx.schoolHolidayPeriod.update({
          where: { id: existing.id },
          data: { endDate: seed.endDate, zone },
        });
        counts.updated += 1;
      } else {
        counts.unchanged += 1;
      }
    }
  }
  return counts;
}

/**
 * Synchronisation système appelée par le déploiement. Elle applique le dernier
 * catalogue embarqué à chaque organisation ayant choisi une zone, sans réseau
 * et sans écraser les périodes manuelles.
 */
export async function syncOfficialSchoolHolidayCatalogs(): Promise<{
  organizations: number;
  created: number;
  updated: number;
  unchanged: number;
  removed: number;
}> {
  const organizations = await db.organization.findMany({
    select: { id: true, schoolHolidaysZone: true },
    orderBy: { id: 'asc' },
  });
  const total = {
    organizations: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    removed: 0,
  };
  for (const organization of organizations) {
    if (!isSchoolHolidayZone(organization.schoolHolidaysZone)) continue;
    const zone = organization.schoolHolidaysZone;
    const counts = await db.$transaction(async (tx) => {
      const result = await syncOfficialCatalogForOrganization(
        tx,
        organization.id,
        zone,
      );
      await audit({
        organizationId: organization.id,
        actorId: null,
        action: 'school_holidays.catalog_sync',
        subjectType: 'organization',
        subjectId: organization.id,
        data: { zone, ...result },
      }, tx);
      return result;
    });
    total.organizations += 1;
    total.created += counts.created;
    total.updated += counts.updated;
    total.unchanged += counts.unchanged;
    total.removed += counts.removed;
  }
  return total;
}

/**
 * Crée (ou met à jour) les périodes officielles de l'année scolaire pour la
 * zone configurée. Idempotent : relancer ne duplique rien.
 */
export async function generateOfficialSchoolHolidays(
  actor: SchoolHolidayActor,
  schoolYear: number,
): Promise<{ created: number; updated: number; unchanged: number; zone: SchoolHolidayZone }> {
  await requireHolidayManager(actor);
  const organization = await db.organization.findUnique({
    where: { id: actor.organizationId },
    select: { schoolHolidaysZone: true },
  });
  const zone = organization?.schoolHolidaysZone;
  if (!isSchoolHolidayZone(zone)) {
    throw new DomainError(
      'school_holidays_zone_required',
      'Choisissez d’abord une zone de vacances scolaires (A, B, C ou Corse).',
    );
  }
  const seeds: SchoolHolidayPeriodSeed[] = officialSchoolHolidayPeriods(zone, schoolYear);
  if (seeds.length === 0) {
    throw new DomainError(
      'school_holidays_year_unavailable',
      `Aucun calendrier officiel embarqué pour l’année scolaire ${schoolYear}-${schoolYear + 1} en ${zone === 'CORSE' ? 'Corse' : `zone ${zone}`}. Ajoutez les périodes manuellement.`,
    );
  }

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  await db.$transaction(async (tx) => {
    for (const seed of seeds) {
      const existing = await tx.schoolHolidayPeriod.findUnique({
        where: {
          organizationId_name_startDate: {
            organizationId: actor.organizationId,
            name: seed.name,
            startDate: seed.startDate,
          },
        },
        select: { id: true, endDate: true, zone: true, source: true },
      });
      if (!existing) {
        await tx.schoolHolidayPeriod.create({
          data: {
            organizationId: actor.organizationId,
            name: seed.name,
            zone,
            startDate: seed.startDate,
            endDate: seed.endDate,
            source: 'official_fr',
          },
        });
        created += 1;
      } else if (existing.source !== 'official_fr') {
        unchanged += 1;
      } else if (existing.endDate !== seed.endDate || existing.zone !== zone) {
        await tx.schoolHolidayPeriod.update({
          where: { id: existing.id },
          data: { endDate: seed.endDate, zone },
        });
        updated += 1;
      } else {
        unchanged += 1;
      }
    }
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'school_holidays.generate',
      subjectType: 'organization',
      subjectId: actor.organizationId,
      data: { schoolYear, zone, created, updated, unchanged },
    }, tx);
  });
  return { created, updated, unchanged, zone };
}

export async function addSchoolHolidayPeriod(
  actor: SchoolHolidayActor,
  input: { name: string; startDate: string; endDate: string },
): Promise<void> {
  await requireHolidayManager(actor);
  const error = validateSchoolHolidayPeriod(input);
  if (error) throw new DomainError('invalid_school_holiday_period', error);
  const organization = await db.organization.findUnique({
    where: { id: actor.organizationId },
    select: { schoolHolidaysZone: true },
  });
  const zone = organization?.schoolHolidaysZone;
  const created = await db.schoolHolidayPeriod.create({
    data: {
      organizationId: actor.organizationId,
      name: input.name.trim(),
      zone: isSchoolHolidayZone(zone) ? zone : 'manual',
      startDate: input.startDate,
      endDate: input.endDate,
      source: 'manual',
    },
  });
  await audit({
    organizationId: actor.organizationId,
    actorId: actor.id,
    action: 'school_holidays.add',
    subjectType: 'school_holiday_period',
    subjectId: created.id,
    data: { name: created.name, startDate: created.startDate, endDate: created.endDate },
  });
}

export async function removeSchoolHolidayPeriod(
  actor: SchoolHolidayActor,
  periodId: string,
): Promise<void> {
  await requireHolidayManager(actor);
  const existing = await db.schoolHolidayPeriod.findFirst({
    where: { id: periodId, organizationId: actor.organizationId },
    select: { id: true, name: true, startDate: true },
  });
  if (!existing) throw notFound('Période de vacances scolaires');
  await db.schoolHolidayPeriod.delete({ where: { id: existing.id } });
  await audit({
    organizationId: actor.organizationId,
    actorId: actor.id,
    action: 'school_holidays.remove',
    subjectType: 'school_holiday_period',
    subjectId: existing.id,
    data: { name: existing.name, startDate: existing.startDate },
  });
}
