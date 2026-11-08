// Bibliothèque d’avatars sans ressource propriétaire :
// raccourcis éditoriaux + catalogue Unicode Emoji complet.

import { getEmojis, type BaseEmoji, type Group } from 'unicode-emoji';

export type AvatarTheme = {
  theme: string;
  description: string;
  emojis: string[];
};

/**
 * Raccourcis génériques. Ils n’imitent aucune licence ou franchise :
 * une image de personnage sous licence peut toujours être importée par l’utilisateur.
 */
export const AVATAR_LIBRARY: AvatarTheme[] = [
  {
    theme: 'Bonne humeur',
    description: 'Sourires et petites têtes mémorables',
    emojis: ['😀', '😄', '😅', '😂', '😊', '🥰', '🤩', '😎', '🤓', '🫡', '🥳', '🫠', '🤪', '🤠', '🥸', '😇'],
  },
  {
    theme: 'Jeux & rétro',
    description: 'Arcade, plateau et aventure',
    emojis: ['🎮', '🕹️', '👾', '🎲', '♟️', '🧩', '🃏', '🎯', '🏆', '🥷', '⚔️', '🛡️', '🏹', '💎', '🗺️', '🏴‍☠️'],
  },
  {
    theme: 'Espace & magie',
    description: 'Science-fiction, créatures et merveilleux',
    emojis: ['🚀', '🛸', '🛰️', '🧑‍🚀', '👽', '🤖', '🔮', '🪄', '✨', '🌙', '🪐', '☄️', '🧙', '🧚', '🐉', '🦄'],
  },
  {
    theme: 'Animaux',
    description: 'Compagnons à poils, plumes ou écailles',
    emojis: ['🐶', '🐱', '🦊', '🐼', '🐸', '🐙', '🐲', '🦖', '🐢', '🦈', '🦉', '🐺', '🦁', '🐯', '🐨', '🐧', '🦦', '🦥', '🦝', '🦋'],
  },
  {
    theme: 'Nature & météo',
    description: 'Du soleil, des plantes et un peu d’air frais',
    emojis: ['🌞', '⭐', '🌟', '🌈', '☀️', '⛅', '❄️', '🌊', '🌴', '🌲', '🍀', '🌻', '🌺', '🌸', '🍄', '🪴', '🌍', '🌋', '🏔️', '🏝️'],
  },
  {
    theme: 'Arts & musique',
    description: 'Pour celles et ceux qui créent',
    emojis: ['🎨', '🖌️', '🎭', '🎬', '📸', '🎸', '🎹', '🎷', '🥁', '🎧', '🎤', '🎼', '📚', '✍️', '🪩', '🎪'],
  },
  {
    theme: 'Sport & aventure',
    description: 'Bouger, explorer, recommencer',
    emojis: ['⚽', '🏀', '🏉', '🎾', '🏓', '🏸', '🥊', '🥋', '🛹', '🚴', '🏊', '🧗', '🏄', '⛷️', '⛺', '🧭'],
  },
  {
    theme: 'Pause gourmande',
    description: 'Les priorités sont les priorités',
    emojis: ['☕', '🫖', '🥐', '🍞', '🍕', '🌮', '🍣', '🍜', '🍩', '🍪', '🍫', '🍓', '🍉', '🥑', '🍺', '🥂'],
  },
  {
    theme: 'Vibes & symboles',
    description: 'Une énergie, une couleur, un signe',
    emojis: ['⚡', '🔥', '💫', '💥', '❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '🤘', '✌️', '🖖', '💪'],
  },
];

export type AvatarEmojiOption = {
  emoji: string;
  description: string;
  group: Group;
  keywords: string[];
  /** Chaîne normalisée prête à être filtrée côté client. */
  searchText: string;
};

export type AvatarEmojiGroup = {
  id: Group;
  label: string;
  shortLabel: string;
  searchAliases: string;
};

export const AVATAR_EMOJI_GROUPS: AvatarEmojiGroup[] = [
  {
    id: 'smileys-emotion',
    label: 'Visages & émotions',
    shortLabel: 'Visages',
    searchAliases: 'visage emotion sourire rire humeur coeur chat singe',
  },
  {
    id: 'people-body',
    label: 'Personnes & gestes',
    shortLabel: 'Personnes',
    searchAliases: 'personne humain geste main corps metier famille sport peau',
  },
  {
    id: 'animals-nature',
    label: 'Animaux & nature',
    shortLabel: 'Animaux',
    searchAliases: 'animal nature chien chat oiseau poisson insecte fleur plante arbre',
  },
  {
    id: 'food-drink',
    label: 'Cuisine & boissons',
    shortLabel: 'Cuisine',
    searchAliases: 'cuisine repas nourriture fruit legume dessert boisson verre cafe',
  },
  {
    id: 'travel-places',
    label: 'Voyages & lieux',
    shortLabel: 'Voyages',
    searchAliases: 'voyage lieu transport voiture avion meteo ciel espace maison monument',
  },
  {
    id: 'activities',
    label: 'Activités & jeux',
    shortLabel: 'Activités',
    searchAliases: 'activite sport jeu loisirs art musique fete recompense retro gaming',
  },
  {
    id: 'objects',
    label: 'Objets',
    shortLabel: 'Objets',
    searchAliases: 'objet vetement son musique telephone ordinateur livre outil science maison',
  },
  {
    id: 'symbols',
    label: 'Symboles',
    shortLabel: 'Symboles',
    searchAliases: 'symbole coeur fleche signe alerte forme nombre lettre couleur',
  },
  {
    id: 'flags',
    label: 'Drapeaux',
    shortLabel: 'Drapeaux',
    searchAliases: 'drapeau pays region nation',
  },
];

const GROUPS_BY_ID = new Map(AVATAR_EMOJI_GROUPS.map((group) => [group.id, group]));

export function normalizeEmojiSearch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLocaleLowerCase('fr')
    .trim();
}

function toOptions(base: BaseEmoji): AvatarEmojiOption[] {
  const group = GROUPS_BY_ID.get(base.group);
  const inheritedSearch = [
    base.description,
    ...base.keywords,
    base.group,
    base.subgroup,
    group?.label ?? '',
    group?.searchAliases ?? '',
  ];

  return [
    {
      emoji: base.emoji,
      description: base.description,
      group: base.group,
      keywords: base.keywords,
      searchText: normalizeEmojiSearch([base.emoji, ...inheritedSearch].join(' ')),
    },
    ...(base.variations ?? []).map((variation) => ({
      emoji: variation.emoji,
      description: variation.description,
      group: base.group,
      keywords: base.keywords,
      searchText: normalizeEmojiSearch(
        [variation.emoji, variation.description, ...inheritedSearch].join(' '),
      ),
    })),
  ];
}

const seenEmoji = new Set<string>();

/**
 * Toutes les séquences RGI du standard Unicode Emoji 17, variantes de teinte
 * comprises. Les glyphes les plus récents dépendent du système de l’utilisateur.
 */
export const UNICODE_AVATAR_EMOJIS: AvatarEmojiOption[] = getEmojis()
  .flatMap(toOptions)
  .filter(({ emoji }) => {
    if (seenEmoji.has(emoji)) return false;
    seenEmoji.add(emoji);
    return true;
  });

export const ALL_AVATAR_EMOJIS = new Set(UNICODE_AVATAR_EMOJIS.map(({ emoji }) => emoji));

export const AVATAR_COLORS = [
  '#5457D6', // indigo Tempo
  '#0EA5A0', // sarcelle
  '#E05C6E', // framboise
  '#D68A2E', // ambre
  '#2F7FD0', // bleu
  '#7C5CE0', // violet
  '#3E9B5F', // vert
  '#FF6B5E', // corail
  '#C026D3',
  '#DB2777',
  '#EA580C',
  '#CA8A04',
  '#65A30D',
  '#059669',
  '#0891B2',
  '#2563EB',
  '#4F46E5',
  '#9333EA',
  '#BE123C',
  '#0F766E',
  '#B45309',
  '#15803D',
  '#0369A1',
  '#6D28D9',
];
