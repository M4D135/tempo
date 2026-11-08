// Sites et agences de l'organisation : structure partagée par les fiches
// utilisateur, les calendriers de jours fériés et la carte des agences.
// Toute écriture est bornée à l'organisation et réservée à team.manage.

import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { checkPermission } from '@/server/acl/engine';
import { audit } from '@/server/services/audit';
import { conflict, DomainError, forbidden, notFound } from '@/server/services/errors';

type SiteActor = { id: string; organizationId: string };

export interface SiteInput {
  name: string;
  address?: string | null;
  postalCode?: string | null;
  city?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  holidayCalendarId?: string | null;
  active: boolean;
}

export interface SiteRow {
  id: string;
  name: string;
  address: string | null;
  postalCode: string | null;
  city: string | null;
  latitude: number | null;
  longitude: number | null;
  active: boolean;
  holidayCalendarId: string | null;
  userCount: number;
}

export function normalizeSiteInput(
  input: SiteInput,
): Omit<Prisma.SiteUncheckedCreateInput, 'organizationId' | 'id'> {
  const name = input.name?.trim() ?? '';
  if (!name || name.length > 80) {
    throw new DomainError('invalid_site_name', 'Nom de site requis (80 caractères maximum).');
  }
  const postalCode = input.postalCode?.trim() ?? '';
  if (postalCode && !/^[0-9A-Za-z -]{2,10}$/.test(postalCode)) {
    throw new DomainError('invalid_postal_code', 'Code postal invalide.');
  }
  const latitude = input.latitude ?? null;
  const longitude = input.longitude ?? null;
  if (latitude != null && (latitude < -90 || latitude > 90)) {
    throw new DomainError('invalid_latitude', 'Latitude invalide (−90 à 90).');
  }
  if (longitude != null && (longitude < -180 || longitude > 180)) {
    throw new DomainError('invalid_longitude', 'Longitude invalide (−180 à 180).');
  }
  if ((latitude == null) !== (longitude == null)) {
    throw new DomainError(
      'incomplete_coordinates',
      'Renseignez latitude et longitude ensemble, ou aucune (le site restera hors carte).',
    );
  }
  const text = (value: string | null | undefined, max: number) => {
    const trimmed = value?.trim();
    return trimmed ? trimmed.slice(0, max) : null;
  };
  return {
    name,
    address: text(input.address, 200),
    postalCode: postalCode || null,
    city: text(input.city, 80),
    latitude,
    longitude,
    holidayCalendarId: input.holidayCalendarId || null,
    active: input.active !== false,
  };
}

async function requireSiteManager(actor: SiteActor) {
  if (!(await checkPermission(actor.id, 'team.manage'))) {
    throw forbidden('La gestion des sites et agences requiert « Gérer les équipes ».');
  }
}

export async function listSites(organizationId: string): Promise<SiteRow[]> {
  const sites = await db.site.findMany({
    where: { organizationId },
    orderBy: [{ active: 'desc' }, { name: 'asc' }],
    select: {
      id: true, name: true, address: true, postalCode: true, city: true,
      latitude: true, longitude: true, active: true, holidayCalendarId: true,
      _count: { select: { users: true } },
    },
  });
  return sites.map(({ _count, ...site }) => ({ ...site, userCount: _count.users }));
}

export async function upsertSite(
  actor: SiteActor,
  siteId: string | null,
  input: SiteInput,
): Promise<SiteRow> {
  await requireSiteManager(actor);
  const data = normalizeSiteInput(input);
  if (data.holidayCalendarId) {
    const calendar = await db.holidayCalendar.findFirst({
      where: { id: data.holidayCalendarId, organizationId: actor.organizationId },
      select: { id: true },
    });
    if (!calendar) throw notFound('Calendrier de jours fériés');
  }
  const saved = await db.$transaction(async (tx) => {
    if (siteId) {
      const existing = await tx.site.findFirst({
        where: { id: siteId, organizationId: actor.organizationId },
        select: { id: true, name: true },
      });
      if (!existing) throw notFound('Site');
      return tx.site.update({ where: { id: existing.id }, data });
    }
    return tx.site.create({
      data: { ...data, organizationId: actor.organizationId },
    });
  });
  await audit({
    organizationId: actor.organizationId,
    actorId: actor.id,
    action: siteId ? 'site.update' : 'site.create',
    subjectType: 'site',
    subjectId: saved.id,
    data: { name: saved.name, active: saved.active },
  });
  return { ...saved, userCount: 0 };
}

/** Un site rattaché à des comptes se désactive, il ne se supprime pas. */
export async function deleteSite(actor: SiteActor, siteId: string): Promise<void> {
  await requireSiteManager(actor);
  const site = await db.site.findFirst({
    where: { id: siteId, organizationId: actor.organizationId },
    select: { id: true, name: true, _count: { select: { users: true } } },
  });
  if (!site) throw notFound('Site');
  if (site._count.users > 0) {
    throw conflict(
      'site_has_users',
      `${site._count.users} compte(s) sont rattachés à « ${site.name} ». Désactivez le site ou rattachez-les ailleurs avant la suppression.`,
    );
  }
  await db.site.delete({ where: { id: site.id } });
  await audit({
    organizationId: actor.organizationId,
    actorId: actor.id,
    action: 'site.delete',
    subjectType: 'site',
    subjectId: site.id,
    data: { name: site.name },
  });
}
