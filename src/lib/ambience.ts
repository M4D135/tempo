// Moteur d’ambiances visuelles : détermine le « moment » du jour à partir de
// la date civile, du calendrier de jours fériés de l’organisation et des
// vacances scolaires en cours. Purement décoratif — aucune règle métier ne
// dépend du résultat (jours fériés, soldes et couverture restent des données
// indépendantes).
//
// Priorité de résolution :
//   1. jour férié (festif ou sobre selon le jour) ;
//   2. jour spécial fixe (Saint-Valentin, fête de la musique, Halloween…) ;
//   3. fenêtre de Pâques (si le calendrier n’a pas répondu) ;
//   4. vacances scolaires en cours (thème par vacation) ;
//   5. saison astronomique (équinoxes/solstices).

import { addDays, easterSunday } from '@/lib/dates';

export type AmbienceKind =
  | 'holiday-festive'   // jour férié célébré
  | 'holiday-solemn'    // jour férié commémoratif : liseré et voile, sans particules
  | 'special-day'       // jour culturel non férié
  | 'school-holiday'    // vacances scolaires en cours
  | 'season';           // saison par défaut

export type AmbienceDirection = 'fall' | 'rise' | 'float';

export interface AmbiencePalette {
  /** Couleur d’accent (laboratoire, aplats). */
  accent: string;
  /** Deux teintes translucides pour le voile de fond de l’accueil. */
  wash: readonly [string, string];
  /** Dégradé CSS du liseré sous la barre du haut. */
  hairline: string;
}

export interface AmbienceMotion {
  direction: AmbienceDirection;
  /** Bornes de durée du parcours d’une particule, en secondes. */
  duration: readonly [number, number];
  /** Amplitude du balancement latéral, en rem. */
  sway: number;
  /** Amplitude de rotation, en degrés. */
  spin: number;
}

export interface AmbienceMoment {
  id: string;
  label: string;
  kind: AmbienceKind;
  /** Glyphe emblème (laboratoire, texte alternatif). */
  motif: string;
  /** Particules du moment (peut être vide quand particles est faux). */
  glyphs: readonly string[];
  palette: AmbiencePalette;
  motion: AmbienceMotion;
  /** Multiplicateur de densité de particules (0,4 – 1,4). */
  intensity: number;
  /** Faux = ambiance sobre : voile et liseré seulement. */
  particles: boolean;
}

export interface AmbienceContext {
  /** Nom du jour férié aujourd’hui (calendrier officiel), sinon null. */
  holidayName?: string | null;
  /** Nom de la période de vacances scolaires en cours, sinon null. */
  schoolHolidayName?: string | null;
}

const motion = (
  direction: AmbienceDirection,
  min: number,
  max: number,
  sway: number,
  spin: number,
): AmbienceMotion => ({ direction, duration: [min, max], sway, spin });

// Dégradé de liseré : bord, pic, bord (les call-sites passent la teinte de
// bord deux fois pour un dégradé symétrique).
const hGradient = (edge: string, peak: string, edgeEnd: string) =>
  `linear-gradient(90deg, ${edge}, ${peak}, ${edgeEnd})`;

export const AMBIENCE_MOMENTS = {
  // — Jours fériés festifs —
  'new-year': {
    id: 'new-year', label: 'Nouvelle année', kind: 'holiday-festive', motif: '🥂',
    glyphs: ['🥂', '✨', '🎊'],
    palette: {
      accent: '#d9a13c',
      wash: ['rgba(217, 161, 60, 0.09)', 'rgba(255, 252, 242, 0.06)'],
      hairline: hGradient('rgba(217,161,60,0.14)', 'rgba(243,219,122,0.34)', 'rgba(217,161,60,0.14)'),
    },
    motion: motion('fall', 9, 16, 1.6, 18), intensity: 1.25, particles: true,
  },
  easter: {
    id: 'easter', label: 'Pâques', kind: 'holiday-festive', motif: '🐣',
    glyphs: ['🐣', '🌷', '🥚'],
    palette: {
      accent: '#e19ac2',
      wash: ['rgba(225, 154, 194, 0.08)', 'rgba(240, 220, 160, 0.06)'],
      hairline: hGradient('rgba(225,154,194,0.12)', 'rgba(240,220,160,0.26)', 'rgba(225,154,194,0.12)'),
    },
    motion: motion('float', 10, 18, 1.5, 10), intensity: 1.0, particles: true,
  },
  'may-day': {
    id: 'may-day', label: 'Fête du Travail', kind: 'holiday-festive', motif: '🌼',
    glyphs: ['🌼', '🕊️', '🌱'],
    palette: {
      accent: '#8fc07a',
      wash: ['rgba(143, 192, 122, 0.08)', 'rgba(245, 250, 235, 0.06)'],
      hairline: hGradient('rgba(143,192,122,0.12)', 'rgba(240,244,200,0.24)', 'rgba(143,192,122,0.12)'),
    },
    motion: motion('float', 10, 17, 1.4, 8), intensity: 0.85, particles: true,
  },
  ascension: {
    id: 'ascension', label: 'Ascension', kind: 'holiday-festive', motif: '☁️',
    glyphs: ['☁️', '🕊️', '🌿'],
    palette: {
      accent: '#86b8c9',
      wash: ['rgba(134, 184, 201, 0.07)', 'rgba(240, 248, 250, 0.06)'],
      hairline: hGradient('rgba(134,184,201,0.12)', 'rgba(235,244,247,0.24)', 'rgba(134,184,201,0.12)'),
    },
    motion: motion('float', 12, 20, 1.2, 6), intensity: 0.7, particles: true,
  },
  pentecost: {
    id: 'pentecost', label: 'Pentecôte', kind: 'holiday-festive', motif: '🕊️',
    glyphs: ['🕊️', '🌿', '✨'],
    palette: {
      accent: '#b08cc9',
      wash: ['rgba(176, 140, 201, 0.07)', 'rgba(243, 239, 247, 0.06)'],
      hairline: hGradient('rgba(176,140,201,0.12)', 'rgba(235,225,244,0.24)', 'rgba(176,140,201,0.12)'),
    },
    motion: motion('float', 11, 18, 1.4, 8), intensity: 0.8, particles: true,
  },
  national: {
    id: 'national', label: 'Fête nationale', kind: 'holiday-festive', motif: '🎆',
    glyphs: ['🎆', '✨', '🎉'],
    palette: {
      accent: '#4f6fd8',
      wash: ['rgba(79, 111, 216, 0.07)', 'rgba(216, 75, 75, 0.06)'],
      hairline: 'linear-gradient(90deg, rgba(59,91,216,0.26), rgba(243,243,247,0.32), rgba(216,75,75,0.26))',
    },
    motion: motion('fall', 8, 14, 1.4, 16), intensity: 1.35, particles: true,
  },
  christmas: {
    id: 'christmas', label: 'Noël', kind: 'holiday-festive', motif: '🎄',
    glyphs: ['🎄', '⭐', '❄️'],
    palette: {
      accent: '#4f9e6b',
      wash: ['rgba(79, 158, 107, 0.08)', 'rgba(217, 161, 60, 0.07)'],
      hairline: hGradient('rgba(79,158,107,0.14)', 'rgba(232,197,110,0.3)', 'rgba(79,158,107,0.14)'),
    },
    motion: motion('fall', 10, 18, 1.5, 12), intensity: 1.2, particles: true,
  },
  'holiday-generic': {
    id: 'holiday-generic', label: 'Jour férié', kind: 'holiday-festive', motif: '🎉',
    glyphs: ['🎉', '✨', '🎈'],
    palette: {
      accent: '#b58ad9',
      wash: ['rgba(181, 138, 217, 0.07)', 'rgba(246, 240, 250, 0.06)'],
      hairline: hGradient('rgba(181,138,217,0.12)', 'rgba(228,210,240,0.24)', 'rgba(181,138,217,0.12)'),
    },
    motion: motion('float', 9, 16, 1.4, 12), intensity: 1.0, particles: true,
  },

  // — Jours fériés sobres : pas de particules, un liseré et un voile discrets —
  victory: {
    id: 'victory', label: 'Victoire 1945', kind: 'holiday-solemn', motif: '🕊️',
    glyphs: ['🕊️'],
    palette: {
      accent: '#5b7fb8',
      wash: ['rgba(91, 127, 184, 0.07)', 'rgba(245, 247, 250, 0.05)'],
      hairline: hGradient('rgba(91,127,184,0.16)', 'rgba(240,244,248,0.3)', 'rgba(91,127,184,0.16)'),
    },
    motion: motion('fall', 14, 20, 0.6, 4), intensity: 0.4, particles: false,
  },
  assumption: {
    id: 'assumption', label: 'Assomption', kind: 'holiday-solemn', motif: '🕯️',
    glyphs: ['🕯️'],
    palette: {
      accent: '#cfa84e',
      wash: ['rgba(207, 168, 78, 0.06)', 'rgba(250, 247, 238, 0.05)'],
      hairline: hGradient('rgba(207,168,78,0.12)', 'rgba(243,230,190,0.22)', 'rgba(207,168,78,0.12)'),
    },
    motion: motion('float', 14, 20, 0.6, 4), intensity: 0.4, particles: false,
  },
  toussaint: {
    id: 'toussaint', label: 'Toussaint', kind: 'holiday-solemn', motif: '🕯️',
    glyphs: ['🕯️'],
    palette: {
      accent: '#b8873b',
      wash: ['rgba(184, 135, 59, 0.06)', 'rgba(247, 240, 228, 0.05)'],
      hairline: hGradient('rgba(184,135,59,0.12)', 'rgba(238,220,180,0.2)', 'rgba(184,135,59,0.12)'),
    },
    motion: motion('fall', 14, 20, 0.6, 4), intensity: 0.4, particles: false,
  },
  armistice: {
    id: 'armistice', label: 'Armistice', kind: 'holiday-solemn', motif: '🕊️',
    glyphs: ['🕊️'],
    palette: {
      accent: '#5b7fb8',
      wash: ['rgba(91, 127, 184, 0.07)', 'rgba(245, 247, 250, 0.05)'],
      hairline: hGradient('rgba(91,127,184,0.16)', 'rgba(240,244,248,0.3)', 'rgba(91,127,184,0.16)'),
    },
    motion: motion('fall', 14, 20, 0.6, 4), intensity: 0.4, particles: false,
  },

  // — Jours spéciaux (non fériés) —
  epiphany: {
    id: 'epiphany', label: 'Épiphanie', kind: 'special-day', motif: '🍰',
    glyphs: ['🍰', '👑'],
    palette: {
      accent: '#b98a4e',
      wash: ['rgba(185, 138, 78, 0.06)', 'rgba(250, 244, 234, 0.05)'],
      hairline: hGradient('rgba(185,138,78,0.1)', 'rgba(238,214,170,0.2)', 'rgba(185,138,78,0.1)'),
    },
    motion: motion('float', 10, 16, 1.2, 10), intensity: 0.7, particles: true,
  },
  valentine: {
    id: 'valentine', label: 'Saint-Valentin', kind: 'special-day', motif: '💐',
    glyphs: ['💐', '❤️', '🕊️'],
    palette: {
      accent: '#d97a8e',
      wash: ['rgba(217, 122, 142, 0.08)', 'rgba(255, 240, 244, 0.06)'],
      hairline: hGradient('rgba(217,122,142,0.12)', 'rgba(248,205,214,0.24)', 'rgba(217,122,142,0.12)'),
    },
    motion: motion('rise', 10, 17, 1.4, 8), intensity: 1.0, particles: true,
  },
  music: {
    id: 'music', label: 'Fête de la musique', kind: 'special-day', motif: '🎵',
    glyphs: ['🎵', '🎶', '🎻'],
    palette: {
      accent: '#9d7fd8',
      wash: ['rgba(157, 127, 216, 0.08)', 'rgba(244, 240, 250, 0.06)'],
      hairline: hGradient('rgba(157,127,216,0.12)', 'rgba(220,208,240,0.24)', 'rgba(157,127,216,0.12)'),
    },
    motion: motion('rise', 9, 16, 1.8, 12), intensity: 1.0, particles: true,
  },
  'back-to-school': {
    id: 'back-to-school', label: 'Rentrée', kind: 'special-day', motif: '✏️',
    glyphs: ['✏️', '🍎', '📚'],
    palette: {
      accent: '#b07347',
      wash: ['rgba(176, 115, 71, 0.07)', 'rgba(248, 240, 232, 0.05)'],
      hairline: hGradient('rgba(176,115,71,0.1)', 'rgba(234,208,178,0.2)', 'rgba(176,115,71,0.1)'),
    },
    motion: motion('float', 10, 17, 1.3, 9), intensity: 0.85, particles: true,
  },
  halloween: {
    id: 'halloween', label: 'Halloween', kind: 'special-day', motif: '🎃',
    glyphs: ['🎃', '🌙', '🕸️'],
    palette: {
      accent: '#d8843f',
      wash: ['rgba(216, 132, 63, 0.09)', 'rgba(84, 60, 140, 0.06)'],
      hairline: 'linear-gradient(90deg, rgba(216,132,63,0.14), rgba(120,96,180,0.24), rgba(216,132,63,0.14))',
    },
    motion: motion('float', 9, 16, 2.0, 14), intensity: 1.1, particles: true,
  },

  // — Vacances scolaires (thème par vacation) —
  'school-summer': {
    id: 'school-summer', label: 'Grandes vacances', kind: 'school-holiday', motif: '🏖️',
    glyphs: ['🏖️', '🍉', '🐬'],
    palette: {
      accent: '#3fa8a0',
      wash: ['rgba(63, 168, 160, 0.08)', 'rgba(255, 246, 215, 0.07)'],
      hairline: hGradient('rgba(63,168,160,0.12)', 'rgba(250,224,160,0.24)', 'rgba(63,168,160,0.12)'),
    },
    motion: motion('float', 13, 21, 1.6, 8), intensity: 0.9, particles: true,
  },
  'school-autumn': {
    id: 'school-autumn', label: 'Vacances de la Toussaint', kind: 'school-holiday', motif: '🍂',
    glyphs: ['🍂', '🧣', '🌰'],
    palette: {
      accent: '#b5743a',
      wash: ['rgba(181, 116, 58, 0.08)', 'rgba(248, 238, 224, 0.05)'],
      hairline: hGradient('rgba(181,116,58,0.12)', 'rgba(232,200,150,0.2)', 'rgba(181,116,58,0.12)'),
    },
    motion: motion('fall', 11, 19, 2.0, 22), intensity: 0.8, particles: true,
  },
  'school-christmas': {
    id: 'school-christmas', label: 'Vacances de Noël', kind: 'school-holiday', motif: '🎄',
    glyphs: ['🎄', '⭐', '🧦'],
    palette: {
      accent: '#4f9e6b',
      wash: ['rgba(79, 158, 107, 0.08)', 'rgba(217, 161, 60, 0.06)'],
      hairline: hGradient('rgba(79,158,107,0.13)', 'rgba(232,197,110,0.26)', 'rgba(79,158,107,0.13)'),
    },
    motion: motion('fall', 11, 18, 1.5, 12), intensity: 1.0, particles: true,
  },
  'school-winter': {
    id: 'school-winter', label: 'Vacances d’hiver', kind: 'school-holiday', motif: '⛷️',
    glyphs: ['⛷️', '❄️', '🧣'],
    palette: {
      accent: '#6fa8dc',
      wash: ['rgba(111, 168, 220, 0.08)', 'rgba(240, 248, 255, 0.06)'],
      hairline: hGradient('rgba(111,168,220,0.12)', 'rgba(214,234,250,0.24)', 'rgba(111,168,220,0.12)'),
    },
    motion: motion('fall', 12, 20, 1.7, 18), intensity: 0.85, particles: true,
  },
  'school-spring': {
    id: 'school-spring', label: 'Vacances de printemps', kind: 'school-holiday', motif: '🌷',
    glyphs: ['🌷', '🐝', '🍃'],
    palette: {
      accent: '#a3c86b',
      wash: ['rgba(163, 200, 107, 0.07)', 'rgba(245, 220, 200, 0.06)'],
      hairline: hGradient('rgba(163,200,107,0.12)', 'rgba(240,224,170,0.22)', 'rgba(163,200,107,0.12)'),
    },
    motion: motion('float', 10, 18, 1.5, 10), intensity: 0.9, particles: true,
  },

  // — Saisons (bornes astronomiques approchées) —
  winter: {
    id: 'winter', label: 'Hiver', kind: 'season', motif: '❄️',
    glyphs: ['❄️', '⛄', '☁️'],
    palette: {
      accent: '#7fb0d8',
      wash: ['rgba(127, 176, 216, 0.08)', 'rgba(240, 248, 255, 0.05)'],
      hairline: hGradient('rgba(127,176,216,0.12)', 'rgba(220,236,248,0.22)', 'rgba(127,176,216,0.12)'),
    },
    motion: motion('fall', 12, 22, 1.8, 22), intensity: 0.8, particles: true,
  },
  spring: {
    id: 'spring', label: 'Printemps', kind: 'season', motif: '🌸',
    glyphs: ['🌸', '🐝', '🌿'],
    palette: {
      accent: '#77b56b',
      wash: ['rgba(119, 181, 107, 0.07)', 'rgba(240, 183, 207, 0.07)'],
      hairline: 'linear-gradient(90deg, rgba(119,181,107,0.12), rgba(240,183,207,0.2), rgba(119,181,107,0.12))',
    },
    motion: motion('float', 10, 18, 1.5, 10), intensity: 0.9, particles: true,
  },
  summer: {
    id: 'summer', label: 'Été', kind: 'season', motif: '☀️',
    glyphs: ['☀️', '🐚', '🌊'],
    palette: {
      accent: '#e8a13c',
      wash: ['rgba(232, 161, 60, 0.08)', 'rgba(120, 196, 214, 0.06)'],
      hairline: 'linear-gradient(90deg, rgba(232,161,60,0.13), rgba(120,196,214,0.2), rgba(232,161,60,0.13))',
    },
    motion: motion('float', 12, 20, 1.6, 8), intensity: 0.95, particles: true,
  },
  autumn: {
    id: 'autumn', label: 'Automne', kind: 'season', motif: '🍂',
    glyphs: ['🍂', '🍁', '🌰'],
    palette: {
      accent: '#c9803f',
      wash: ['rgba(201, 128, 63, 0.08)', 'rgba(248, 234, 210, 0.06)'],
      hairline: hGradient('rgba(201,128,63,0.12)', 'rgba(238,206,152,0.2)', 'rgba(201,128,63,0.12)'),
    },
    motion: motion('fall', 11, 19, 2.2, 26), intensity: 0.9, particles: true,
  },
} as const satisfies Record<string, AmbienceMoment>;

export type AmbienceMomentId = keyof typeof AMBIENCE_MOMENTS;

/** Catalogue complet, ordonné pour le laboratoire d’ambiances. */
export const AMBIENCE_CATALOG: readonly AmbienceMoment[] = [
  AMBIENCE_MOMENTS['new-year'], AMBIENCE_MOMENTS.epiphany, AMBIENCE_MOMENTS.valentine,
  AMBIENCE_MOMENTS.winter, AMBIENCE_MOMENTS.spring, AMBIENCE_MOMENTS.easter,
  AMBIENCE_MOMENTS['may-day'], AMBIENCE_MOMENTS.victory, AMBIENCE_MOMENTS.music,
  AMBIENCE_MOMENTS.ascension, AMBIENCE_MOMENTS.pentecost, AMBIENCE_MOMENTS.summer,
  AMBIENCE_MOMENTS.national, AMBIENCE_MOMENTS.assumption, AMBIENCE_MOMENTS['school-summer'],
  AMBIENCE_MOMENTS['back-to-school'], AMBIENCE_MOMENTS.autumn, AMBIENCE_MOMENTS.halloween,
  AMBIENCE_MOMENTS.toussaint, AMBIENCE_MOMENTS['school-autumn'], AMBIENCE_MOMENTS['school-winter'],
  AMBIENCE_MOMENTS.armistice, AMBIENCE_MOMENTS.christmas, AMBIENCE_MOMENTS['school-christmas'],
  AMBIENCE_MOMENTS['school-spring'], AMBIENCE_MOMENTS['holiday-generic'],
];

// Fériés festifs connus (noms du générateur officiel français embarqué).
const FESTIVE_HOLIDAYS: Record<string, AmbienceMomentId> = {
  '1er janvier': 'new-year',
  'Lundi de Pâques': 'easter',
  '1er mai': 'may-day',
  'Ascension': 'ascension',
  'Lundi de Pentecôte': 'pentecost',
  '14 juillet': 'national',
  'Jour de Noël': 'christmas',
  '2ème jour de Noël': 'christmas',
};

// Fériés commémoratifs ou recueillants : ambiance sobre, sans particules.
const SOLEMN_HOLIDAYS: Record<string, AmbienceMomentId> = {
  '8 mai': 'victory',
  'Vendredi saint': 'armistice',
  'Assomption': 'assumption',
  'Toussaint': 'toussaint',
  '11 novembre': 'armistice',
};

function inRange(date: string, start: string, end: string): boolean {
  return start <= date && date <= end;
}

function md(date: string): string {
  return date.slice(5); // MM-DD
}

/** Thème de vacances scolaires selon le nom officiel de la période. */
export function schoolHolidayThemeId(name: string): AmbienceMomentId | null {
  const lower = name.toLowerCase();
  if (lower.includes('été') || lower.includes('grandes vacances') || lower.includes('ete')) return 'school-summer';
  if (lower.includes('toussaint')) return 'school-autumn';
  if (lower.includes('noël') || lower.includes('noel')) return 'school-christmas';
  if (lower.includes('hiver')) return 'school-winter';
  if (lower.includes('printemps')) return 'school-spring';
  return null;
}

/**
 * Moment d’ambiance du jour. `ctx` apporte le férié du calendrier de
 * l’organisation et la période de vacances scolaires en cours ; sans
 * contexte (ou module vacances désactivé), la résolution reste correcte
 * grâce aux fenêtres embarquées.
 */
export function resolveAmbience(date: string, ctx: AmbienceContext = {}): AmbienceMoment {
  const year = Number(date.slice(0, 4));
  const mmdd = md(date);

  // 1. Jour férié (calendrier officiel de l’organisation).
  const holidayName = ctx.holidayName ?? null;
  if (holidayName) {
    const festive = FESTIVE_HOLIDAYS[holidayName];
    if (festive) return AMBIENCE_MOMENTS[festive];
    const solemn = SOLEMN_HOLIDAYS[holidayName];
    if (solemn) return AMBIENCE_MOMENTS[solemn];
    // Férié hors catalogue (ajouté manuellement par l’organisation) : festif.
    return AMBIENCE_MOMENTS['holiday-generic'];
  }

  // 2. Jours spéciaux fixes (hors calendrier).
  if (mmdd === '12-31' || mmdd <= '01-03') return AMBIENCE_MOMENTS['new-year'];
  if (mmdd === '01-06') return AMBIENCE_MOMENTS.epiphany;
  if (mmdd === '02-14') return AMBIENCE_MOMENTS.valentine;
  if (mmdd === '06-21') return AMBIENCE_MOMENTS.music;
  if (mmdd >= '08-26' && mmdd <= '09-05') return AMBIENCE_MOMENTS['back-to-school'];
  if (mmdd >= '10-29' && mmdd <= '10-31') return AMBIENCE_MOMENTS.halloween;
  if (mmdd >= '12-20' && mmdd <= '12-30') return AMBIENCE_MOMENTS.christmas;
  if (mmdd >= '07-13' && mmdd <= '07-15') return AMBIENCE_MOMENTS.national;

  // 3. Fenêtre de Pâques (repli sans calendrier ; avec calendrier, le lundi
  //    de Pâques est déjà résolu à l’étape 1).
  const easter = easterSunday(year);
  if (inRange(date, addDays(easter, -2), addDays(easter, 2))) {
    return AMBIENCE_MOMENTS.easter;
  }

  // 4. Vacances scolaires en cours.
  const schoolName = ctx.schoolHolidayName ?? null;
  if (schoolName) {
    const theme = schoolHolidayThemeId(schoolName);
    if (theme) return AMBIENCE_MOMENTS[theme];
  }

  // 5. Saison astronomique (équinoxes/solstices approchés).
  return seasonForDate(date);
}

/** Saison astronomique du jour (résolution de dernier étage). */
export function seasonForDate(date: string): AmbienceMoment {
  const mmdd = md(date);
  if (mmdd >= '03-20' && mmdd < '06-21') return AMBIENCE_MOMENTS.spring;
  if (mmdd >= '06-21' && mmdd < '09-23') return AMBIENCE_MOMENTS.summer;
  if (mmdd >= '09-23' && mmdd < '12-21') return AMBIENCE_MOMENTS.autumn;
  return AMBIENCE_MOMENTS.winter;
}

// ── Personnalisation par organisation ─────────────────────────────────────
// Chaque moment peut être coupé (retombée sur la saison du jour) et recevoir
// sa couleur d’accent — le halo et le liseré se reconstruisent autour d’elle.
// Les anciens glyphes sont encore lus pour compatibilité des réglages JSON,
// mais la couche graphique ne les affiche plus.

export interface AmbienceOverride {
  /** Faux = moment désactivé pour l’organisation (retombe sur la saison). */
  enabled: boolean;
  /** Ancien réglage de particules, conservé sans rendu pour compatibilité. */
  glyphs?: string[];
  /** Couleur d’accent ; reconstruit voile et liseré. */
  accent?: string | null;
}

export type AmbienceOverrides = Record<string, AmbienceOverride>;

const EMOJI_GLYPH_PATTERN =
  /\p{Extended_Pictographic}(?:[\uFE0F\u{1F3FB}-\u{1F3FF}])*(?:\u200D\p{Extended_Pictographic}(?:[\uFE0F\u{1F3FB}-\u{1F3FF}])*)*|[\u{1F1E6}-\u{1F1FF}]{2}/gu;

/** Découpe une saisie libre en emojis individuels (quatre retenus au plus). */
export function splitAmbienceGlyphs(text: string): string[] {
  return [...text.matchAll(EMOJI_GLYPH_PATTERN)].map((match) => match[0]).slice(0, 4);
}

function hexToRgb(hex: string): [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function rgba(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function mixTowardWhite(hex: string, amount: number): string {
  const [r, g, b] = hexToRgb(hex);
  const mix = (channel: number) =>
    Math.round(channel + (255 - channel) * amount).toString(16).padStart(2, '0');
  return `#${mix(r)}${mix(g)}${mix(b)}`;
}

/** Reconstruit la palette d’un moment autour d’une couleur d’accent. */
function paletteForAccent(accent: string): AmbiencePalette {
  const peak = mixTowardWhite(accent, 0.55);
  return {
    accent,
    wash: [rgba(accent, 0.08), rgba(peak, 0.06)],
    hairline: `linear-gradient(90deg, ${rgba(accent, 0.14)}, ${rgba(peak, 0.3)}, ${rgba(accent, 0.14)})`,
  };
}

/** Applique une personnalisation d’organisation sur un moment du catalogue. */
export function customizeMoment(
  moment: AmbienceMoment,
  override: AmbienceOverride | undefined,
): AmbienceMoment {
  if (!override) return moment;
  return {
    ...moment,
    glyphs: override.glyphs && override.glyphs.length > 0 ? override.glyphs : moment.glyphs,
    palette: override.accent ? paletteForAccent(override.accent) : moment.palette,
  };
}

/**
 * Moment réellement affiché : résolution du jour puis application des
 * réglages de l’organisation. Un moment désactivé retombe sur la saison
 * du jour ; une saison désactivée éteint l’ambiance (null).
 */
export function resolveEffectiveAmbience(
  date: string,
  ctx: AmbienceContext = {},
  overrides: AmbienceOverrides = {},
): AmbienceMoment | null {
  const base = resolveAmbience(date, ctx);
  const baseOverride = overrides[base.id];
  if (baseOverride?.enabled === false) {
    const season = seasonForDate(date);
    const seasonOverride = overrides[season.id];
    if (seasonOverride?.enabled === false) return null;
    return customizeMoment(season, seasonOverride);
  }
  return customizeMoment(base, baseOverride);
}
