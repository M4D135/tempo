import { randomInt } from 'node:crypto';
import { AVATAR_COLORS, AVATAR_LIBRARY } from '@/lib/avatar-library';

const EMOJIS = AVATAR_LIBRARY.flatMap((group) => group.emojis);

/** Attribue une identité visuelle accueillante dès la création du compte. */
export function randomDefaultAvatar(): {
  avatarEmoji: string;
  avatarColor: string;
} {
  return {
    avatarEmoji: EMOJIS[randomInt(EMOJIS.length)]!,
    avatarColor: AVATAR_COLORS[randomInt(AVATAR_COLORS.length)]!,
  };
}
