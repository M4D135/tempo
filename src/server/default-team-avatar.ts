import { randomInt } from 'node:crypto';

/** Raccourcis génériques, sans marque ni franchise, adaptés à une activité. */
export const TEAM_AVATAR_EMOJIS = [
  '🌟', '🚀', '🧭', '🛠️', '🎯', '🧩', '⚡', '🌈',
  '🦊', '🐼', '🦉', '🐙', '🐢', '🦋', '🐬', '🦦',
  '🎮', '🕹️', '👾', '🎲', '♟️', '🏆', '💎', '🗺️',
  '🔮', '🪄', '✨', '🌙', '🪐', '☄️', '🤖', '🛸',
  '🎨', '🎸', '🎧', '🎬', '📚', '📸', '🎭', '🪩',
  '☕', '🍕', '🥐', '🍉', '🌮', '🍩', '🥑', '🥂',
] as const;

/**
 * Privilégie un emoji encore inutilisé dans le tenant. Si le catalogue est
 * épuisé, le tirage reste valide sans empêcher la création d’une équipe.
 */
export function randomDefaultTeamAvatar(
  alreadyUsed: ReadonlySet<string> = new Set(),
): { avatarKind: 'EMOJI'; avatarValue: string } {
  const available = TEAM_AVATAR_EMOJIS.filter((emoji) => !alreadyUsed.has(emoji));
  const pool = available.length > 0 ? available : TEAM_AVATAR_EMOJIS;
  return {
    avatarKind: 'EMOJI',
    avatarValue: pool[randomInt(pool.length)]!,
  };
}
