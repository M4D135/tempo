'use server';

// Recherche de collaborateurs pour la palette de commandes.
// Le périmètre est appliqué CÔTÉ SERVEUR selon les permissions de calendrier.

import { z } from 'zod';
import { db } from '@/server/db';
import { requireUser } from '@/server/auth';
import type { Prisma } from '@/generated/prisma/client';
import { getEffectivePermissions } from '@/server/acl/engine';
import { todayISO } from '@/lib/dates';
import { membershipOverlapsPeriodWhere } from '@/server/services/team-scope';

export interface PaletteUser {
  id: string;
  name: string;
  teamId: string | null;
  teamName: string | null;
  emoji: string | null;
  color: string | null;
  imageUrl: string | null;
  zoom: number;
  offsetX: number;
  offsetY: number;
}

const querySchema = z.string().trim().min(1).max(80);

export async function searchUsersAction(rawQuery: string): Promise<PaletteUser[]> {
  const user = await requireUser();
  const parsed = querySchema.safeParse(rawQuery);
  if (!parsed.success) return [];
  const q = parsed.data;
  const permissions = await getEffectivePermissions(user.id);
  const today = todayISO(user.timezone);

  let scope: Prisma.UserWhereInput;
  if (permissions.has('calendar.view.all')) {
    scope = {
      organizationId: user.organizationId,
      OR: [
        {
          primaryTeam: {
            organizationId: user.organizationId,
            active: true,
          },
        },
        {
          memberships: {
            some: {
              team: {
                organizationId: user.organizationId,
                active: true,
              },
              ...membershipOverlapsPeriodWhere({
                start: today,
                end: today,
              }),
            },
          },
        },
      ],
    };
  } else if (permissions.has('calendar.view.team')) {
    scope = {
      organizationId: user.organizationId,
      OR: [
        { managerId: user.id },
        { primaryTeam: { managerId: user.id } },
        ...(user.primaryTeamId ? [{ primaryTeamId: user.primaryTeamId }] : []),
      ],
    };
  } else {
    scope = { id: user.id, organizationId: user.organizationId };
  }

  const users = await db.user.findMany({
    where: {
      AND: [
        scope,
        { status: 'ACTIVE' },
        {
          OR: [
            { firstName: { contains: q, mode: 'insensitive' } },
            { lastName: { contains: q, mode: 'insensitive' } },
            { displayName: { contains: q, mode: 'insensitive' } },
          ],
        },
      ],
    },
    take: 6,
    orderBy: { firstName: 'asc' },
    select: {
      id: true, firstName: true, lastName: true, displayName: true,
      avatarEmoji: true, avatarColor: true, avatarImage: true,
      avatarZoom: true, avatarOffsetX: true, avatarOffsetY: true,
      primaryTeamId: true, primaryTeam: { select: { name: true } },
    },
  });

  return users.map((u) => ({
    id: u.id,
    name: u.displayName ?? `${u.firstName} ${u.lastName}`,
    teamId: u.primaryTeamId,
    teamName: u.primaryTeam?.name ?? null,
    emoji: u.avatarEmoji,
    color: u.avatarColor,
    imageUrl: u.avatarImage ? `/avatars/${u.id}` : null,
    zoom: u.avatarZoom,
    offsetX: u.avatarOffsetX,
    offsetY: u.avatarOffsetY,
  }));
}
