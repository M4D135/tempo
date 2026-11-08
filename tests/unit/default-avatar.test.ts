import { describe, expect, it } from 'vitest';
import { AVATAR_COLORS, ALL_AVATAR_EMOJIS } from '@/lib/avatar-library';
import { randomDefaultAvatar } from '@/server/default-avatar';

describe('avatar attribué par défaut', () => {
  it('utilise toujours la bibliothèque et la palette Tempo', () => {
    for (let index = 0; index < 50; index++) {
      const avatar = randomDefaultAvatar();
      expect(ALL_AVATAR_EMOJIS.has(avatar.avatarEmoji)).toBe(true);
      expect(AVATAR_COLORS).toContain(avatar.avatarColor);
    }
  });
});
