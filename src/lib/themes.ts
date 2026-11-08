// Thèmes de couleur de l'interface — chaque utilisateur choisit le sien
// (persisté en cookie serveur : le rendu est correct dès le premier pixel).
// Chaque thème définit une paire claire/sombre : voir globals.css, blocs
// [data-theme='…'] et [data-theme='…'].dark. « tempo » = tokens racine.

export interface ColorTheme {
  id: string;
  label: string;
  /** Couleurs d'aperçu : primaire en clair et en sombre. */
  light: string;
  dark: string;
}

export const COLOR_THEMES: readonly ColorTheme[] = [
  { id: 'tempo', label: 'Tempo', light: '#5457d6', dark: '#8385f0' },
  { id: 'ocean', label: 'Océan', light: '#0e7490', dark: '#67d5e8' },
  { id: 'foret', label: 'Forêt', light: '#15803d', dark: '#7ee29a' },
  { id: 'couchant', label: 'Couchant', light: '#c2410c', dark: '#fb9a62' },
  { id: 'lavande', label: 'Lavande', light: '#7c3aed', dark: '#c4a8fb' },
  { id: 'sable', label: 'Sable', light: '#a16207', dark: '#ecc36a' },
  { id: 'menthe', label: 'Menthe', light: '#0d9488', dark: '#6fe2d4' },
  { id: 'grenat', label: 'Grenat', light: '#be123c', dark: '#fb7d9c' },
  { id: 'ardoise', label: 'Ardoise', light: '#475569', dark: '#b3c0d4' },
  { id: 'aube', label: 'Aube', light: '#db2777', dark: '#f9a8d4' },
  { id: 'minuit', label: 'Minuit', light: '#1d4ed8', dark: '#93b4fb' },
  { id: 'automne', label: 'Automne', light: '#b45309', dark: '#f0b264' },
  { id: 'bordeaux', label: 'Bordeaux', light: '#9f1239', dark: '#fb7185' },
  { id: 'emeraude', label: 'Émeraude', light: '#047857', dark: '#6ee7b7' },
  { id: 'or', label: 'Or', light: '#a16207', dark: '#fbbf24' },
  { id: 'corail', label: 'Corail', light: '#e11d48', dark: '#fda4af' },
  { id: 'indigo', label: 'Indigo', light: '#4338ca', dark: '#a5b4fc' },
  { id: 'turquoise', label: 'Turquoise', light: '#0f766e', dark: '#5eead4' },
  { id: 'rose', label: 'Rose', light: '#be185d', dark: '#f9a8d4' },
  { id: 'ambre', label: 'Ambre', light: '#b45309', dark: '#fcd34d' },
  { id: 'caramel', label: 'Caramel', light: '#92400e', dark: '#f5a623' },
  { id: 'glace', label: 'Glace', light: '#0369a1', dark: '#7dd3fc' },
  { id: 'safran', label: 'Safran', light: '#b45309', dark: '#fbbf24' },
  { id: 'sapin', label: 'Sapin', light: '#14532d', dark: '#6ee7a0' },
  { id: 'cerise', label: 'Cerise', light: '#be123c', dark: '#fb7185' },
  { id: 'perle', label: 'Perle', light: '#64748b', dark: '#cbd5e1' },
  { id: 'cuivre', label: 'Cuivre', light: '#b45309', dark: '#f59e0b' },
  { id: 'violet', label: 'Violet', light: '#6d28d9', dark: '#a78bfa' },
  { id: 'pistache', label: 'Pistache', light: '#4d7c0f', dark: '#a3e635' },
  { id: 'lagon', label: 'Lagon', light: '#0d9488', dark: '#5eead4' },
  { id: 'brique', label: 'Brique', light: '#9a3412', dark: '#fb923c' },
  { id: 'vanille', label: 'Vanille', light: '#a16207', dark: '#fde047' },
  { id: 'graphite', label: 'Graphite', light: '#374151', dark: '#9ca3af' },
  { id: 'citron', label: 'Citron', light: '#a3e635', dark: '#d9f99d' },
  { id: 'myrte', label: 'Myrte', light: '#166534', dark: '#86efac' },
];

export const DEFAULT_THEME = 'tempo';

export function isColorTheme(value: string | null | undefined): value is string {
  return !!value && COLOR_THEMES.some((theme) => theme.id === value);
}
