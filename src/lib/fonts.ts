// Polices d'interface au choix de chaque utilisateur. Les variables Next.js
// Font sont posées au layout racine ; le choix persisté devient un attribut
// data-font sur <html>, et globals.css branche --font-ui dessus.

export interface UiFont {
  id: string;
  label: string;
  description: string;
}

export const UI_FONTS: readonly UiFont[] = [
  { id: 'geiste', label: 'Tempo', description: 'Géométrique, équilibrée (défaut)' },
  { id: 'ronde', label: 'Ronde', description: 'Douce et chaleureuse' },
  { id: 'serif', label: 'Classique', description: 'Avec empattements, élégante' },
  { id: 'mono', label: 'Mono', description: 'Chasse fixe, esprit terminal' },
  { id: 'sora', label: 'Sora', description: 'Moderne, légèrement condensée' },
  { id: 'grotesque', label: 'Grotesque', description: 'Sans-serif technique, caractère affirmé' },
  { id: 'lora', label: 'Lora', description: 'Serif contemporaine, lisible' },
  { id: 'jetbrains', label: 'JetBrains', description: 'Mono lisible, pensée pour l’interface' },
];

export const DEFAULT_FONT = 'geiste';

export function isUiFont(value: string | null | undefined): boolean {
  return !!value && UI_FONTS.some((font) => font.id === value);
}
