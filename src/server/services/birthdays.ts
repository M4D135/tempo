import { getFeatureState } from './feature-configuration';
import { db } from '@/server/db';
import { isValidISODate } from '@/lib/dates';
import { birthdayDateForMonth } from '@/server/domain/birthdays';

/**
 * Projection publique minimale d'un anniversaire.
 * Elle exclut volontairement birthDate, birthdayVisible, année de naissance et âge.
 */
export interface PublicBirthdayEvent {
  userId: string;
  userName: string;
  firstName: string;
  date: string;
  emoji: string | null;
  avatarColor: string | undefined;
  imageUrl: string | null;
  avatarZoom: number;
  avatarOffsetX: number;
  avatarOffsetY: number;
}

export async function listCalendarBirthdays(input: {
  organizationId: string;
  userIds: string[];
  month: string;
}): Promise<PublicBirthdayEvent[]> {
  if (input.userIds.length === 0) return [];
  if (!(await getFeatureState(input.organizationId)).enabled.birthdays) return [];

  const users = await db.user.findMany({
    where: {
      id: { in: input.userIds },
      organizationId: input.organizationId,
      status: 'ACTIVE',
      birthdayVisible: true,
      birthDate: { not: null },
    },
    orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    select: {
      id: true,
      firstName: true,
      lastName: true,
      displayName: true,
      birthDate: true,
      avatarEmoji: true,
      avatarColor: true,
      avatarImage: true,
      avatarZoom: true,
      avatarOffsetX: true,
      avatarOffsetY: true,
    },
  });

  return users.flatMap((user) => {
    // Défense en profondeur si une ancienne donnée a contourné la validation.
    if (!user.birthDate || !isValidISODate(user.birthDate)) return [];
    const date = birthdayDateForMonth(user.birthDate, input.month);
    if (!date) return [];
    return [{
      userId: user.id,
      userName: user.displayName ?? `${user.firstName} ${user.lastName}`,
      firstName: user.firstName,
      date,
      emoji: user.avatarEmoji,
      avatarColor: user.avatarColor ?? undefined,
      imageUrl: user.avatarImage ? `/avatars/${user.id}` : null,
      avatarZoom: user.avatarZoom,
      avatarOffsetX: user.avatarOffsetX,
      avatarOffsetY: user.avatarOffsetY,
    }];
  });
}
