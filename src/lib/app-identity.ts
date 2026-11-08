// Identité de l'application installable (lot 18, rapport F « Faits demandés »).
// Le manifeste, les métadonnées et les icônes lisent ces valeurs : un seul
// endroit pour le nom, la description, les couleurs d'écran et les icônes.

export const APP_NAME = 'Tempo';

export const APP_DESCRIPTION =
  'Planning, pointage et continuité d’équipe : horaires de bureau, cycles, congés et relève avec des fonctions configurables.';

/** Fond des thèmes clair et sombre : jeton `--bg` de `:root` et de `.dark` (globals.css). */
export const APP_CANVAS = { light: '#f4f5f9', dark: '#0e0f14' } as const;

/** Icônes du manifeste, servies par `src/app/icon.tsx` sous `/icon/<id>`.
 * « maskable » garde le dessin dans la zone sûre des icônes adaptatives Android. */
export const APP_ICONS = [
  { id: '192', size: 192, purpose: 'any' },
  { id: '512', size: 512, purpose: 'any' },
  { id: 'maskable', size: 512, purpose: 'maskable' },
] as const;

export type AppIcon = (typeof APP_ICONS)[number];

export function appIconById(id: string): AppIcon | null {
  return APP_ICONS.find((icon) => icon.id === id) ?? null;
}

/** Icône d'écran d'accueil iOS, servie par `src/app/apple-icon.tsx`. */
export const APPLE_ICON_SIZE = 180;
