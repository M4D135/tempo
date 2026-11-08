import { describe, expect, it } from 'vitest';
import {
  randomDefaultTeamAvatar,
  TEAM_AVATAR_EMOJIS,
} from '@/server/default-team-avatar';

describe('avatar attribué aux nouvelles équipes', () => {
  it('privilégie une valeur encore libre dans le tenant', () => {
    const remaining = TEAM_AVATAR_EMOJIS[TEAM_AVATAR_EMOJIS.length - 1]!;
    const used = new Set(TEAM_AVATAR_EMOJIS.slice(0, -1));
    expect(randomDefaultTeamAvatar(used)).toEqual({
      avatarKind: 'EMOJI',
      avatarValue: remaining,
    });
  });

  it('continue de fonctionner quand le catalogue est épuisé', () => {
    const avatar = randomDefaultTeamAvatar(new Set(TEAM_AVATAR_EMOJIS));
    expect(avatar.avatarKind).toBe('EMOJI');
    expect(TEAM_AVATAR_EMOJIS).toContain(avatar.avatarValue);
  });
});
