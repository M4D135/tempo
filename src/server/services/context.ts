// Chargement du contexte de calcul d'un utilisateur :
// rythme de travail, jours fériés applicables, politique active d'un type.

import { db } from '@/server/db';
import { defaultSchedule, type ScheduleDay } from '@/server/domain/duration';
import type { Prisma } from '@/generated/prisma/client';
import { todayISO } from '@/lib/dates';
import { DomainError } from './errors';

type Tx = Prisma.TransactionClient;

export async function getOrganization(slug?: string, tx?: Tx) {
  const client = tx ?? db;
  if (slug) {
    const organization = await client.organization.findUnique({
      where: { slug },
    });
    if (!organization) {
      throw new DomainError(
        'organization_not_found',
        'Code espace inconnu. Vérifiez le lien transmis par votre administrateur.',
        404,
      );
    }
    return organization;
  }

  const organizations = await client.organization.findMany({
    orderBy: { createdAt: 'asc' },
    take: 2,
  });
  if (organizations.length === 0) {
    throw new Error('Aucune organisation configurée — lancer le seed ou l’assistant d’initialisation.');
  }
  if (organizations.length > 1) {
    throw new DomainError(
      'organization_required',
      'Indiquez le code de votre espace Tempo.',
      400,
    );
  }
  return organizations[0];
}

export async function getScheduleFor(userId: string, tx?: Tx): Promise<ScheduleDay[]> {
  const user = await (tx ?? db).user.findUnique({
    where: { id: userId },
    include: { workSchedule: { include: { days: true } } },
  });
  const days = user?.workSchedule?.days;
  if (!days || days.length === 0) return defaultSchedule();
  return days.map((d) => ({
    weekday: d.weekday,
    working: d.working,
    morningWorking: d.morningWorking,
    afternoonWorking: d.afternoonWorking,
  }));
}

/**
 * Jours fériés applicables à un utilisateur.
 * Le calendrier du site est prioritaire. Sans site, un calendrier unique dans
 * l'organisation est accepté ; toute configuration absente ou ambiguë est
 * remontée au lieu d'appliquer silencieusement le calendrier d'un autre site.
 */
export async function getHolidaysFor(
  userId: string,
  range: { start: string; end: string },
  tx?: Tx,
  /** Calculs de durée (constat L4) : une année de la plage sans aucun férié
   * n'est pas générée ; compter ses fériés comme travaillés serait faux en
   * silence. Les affichages restent tolérants. */
  options: { requireYears?: boolean } = {},
): Promise<Set<string>> {
  const client = tx ?? db;
  const user = await client.user.findUnique({
    where: { id: userId },
    select: {
      organizationId: true,
      site: {
        select: {
          name: true,
          holidayCalendarId: true,
          holidayCalendar: {
            select: {
              id: true,
              organizationId: true,
            },
          },
        },
      },
    },
  });
  if (!user) throw new DomainError('user_not_found', 'Utilisateur introuvable.', 404);

  let calendarId: string;
  if (user.site) {
    const calendar = user.site.holidayCalendar;
    if (!calendar || !user.site.holidayCalendarId) {
      throw new DomainError(
        'site_holiday_calendar_missing',
        `Aucun calendrier de jours fériés n’est associé au site « ${user.site.name} ». Contactez l’administration avant de calculer cette absence.`,
        409,
      );
    }
    if (calendar.organizationId !== user.organizationId) {
      throw new DomainError(
        'site_holiday_calendar_mismatch',
        'Le calendrier de jours fériés du site appartient à une autre organisation. Corrigez la configuration du site.',
        409,
      );
    }
    calendarId = calendar.id;
  } else {
    calendarId = await organizationHolidayCalendarId(client, user.organizationId);
  }
  return holidaysOfCalendar(client, calendarId, range, options);
}

/** Calendrier d'une personne sans site : le calendrier unique de l'organisation, sinon une erreur qui dit quoi faire. */
async function organizationHolidayCalendarId(client: Tx | typeof db, organizationId: string): Promise<string> {
  const calendars = await client.holidayCalendar.findMany({
    where: { organizationId },
    orderBy: { name: 'asc' },
    take: 2,
    select: { id: true },
  });
  if (calendars.length === 0) {
    throw new DomainError(
      'holiday_calendar_missing',
      'Aucun calendrier de jours fériés n’est configuré. Contactez l’administration avant de calculer cette absence.',
      409,
    );
  }
  if (calendars.length > 1) {
    throw new DomainError(
      'holiday_calendar_ambiguous',
      'Plusieurs calendriers de jours fériés existent : rattachez l’utilisateur à un site pour choisir le bon.',
      409,
    );
  }
  return calendars[0].id;
}

/**
 * Jours fériés d'une personne qui n'a pas encore de compte (import) : la même
 * règle qu'un compte sans site, bornée à l'organisation donnée.
 */
export async function getOrganizationHolidays(
  organizationId: string,
  range: { start: string; end: string },
  tx?: Tx,
  options: { requireYears?: boolean } = {},
): Promise<Set<string>> {
  const client = tx ?? db;
  return holidaysOfCalendar(client, await organizationHolidayCalendarId(client, organizationId), range, options);
}

async function holidaysOfCalendar(
  client: Tx | typeof db,
  calendarId: string,
  range: { start: string; end: string },
  options: { requireYears?: boolean },
): Promise<Set<string>> {
  const holidays = await client.holiday.findMany({
    where: {
      holidayCalendarId: calendarId,
      date: { gte: range.start, lte: range.end },
    },
  });
  if (options.requireYears) {
    for (let year = Number(range.start.slice(0, 4)); year <= Number(range.end.slice(0, 4)); year++) {
      const known = await client.holiday.count({ where: { holidayCalendarId: calendarId, date: { gte: `${year}-01-01`, lte: `${year}-12-31` } } });
      if (!known) {
        throw new DomainError(
          'holiday_year_missing',
          `Les jours fériés de ${year} ne sont pas encore générés pour ce calendrier. L’administration doit les générer (Administration → Jours fériés) avant de calculer cette absence.`,
          409,
        );
      }
    }
  }
  return new Set(holidays.map((h) => h.date));
}

/** Constat L8 (défaut F4) : un type qui a des politiques mais aucune valable
 * à la date de l'absence est refusé, au lieu d'appliquer en silence les
 * valeurs par défaut (prévenance, maximum, découvert). Un type sans aucune
 * politique garde son comportement. */
export async function requireApplicablePolicy(leaveTypeId: string, effectiveDate: string, tx?: Tx) {
  const policy = await getActivePolicy(leaveTypeId, tx, effectiveDate);
  if (policy) return policy;
  if (await (tx ?? db).leavePolicy.count({ where: { leaveTypeId, active: true } })) {
    throw new DomainError(
      'policy_out_of_validity',
      `Aucune règle de ce type d’absence n’est valable au ${effectiveDate}. L’administration doit étendre la période de validité de sa politique (Administration → Période CP).`,
      409,
    );
  }
  return null;
}

/** Politique active d'un type d'absence (la plus récente si plusieurs). */
export async function getActivePolicy(leaveTypeId: string, tx?: Tx, effectiveDate = todayISO()) {
  return (tx ?? db).leavePolicy.findFirst({
    where: {
      leaveTypeId,
      active: true,
      AND: [
        { OR: [{ validFrom: null }, { validFrom: { lte: effectiveDate } }] },
        { OR: [{ validTo: null }, { validTo: { gte: effectiveDate } }] },
      ],
    },
    orderBy: [{ validFrom: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
  });
}
