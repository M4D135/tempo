import { describe, expect, it } from 'vitest';
import {
  AMBIENCE_CATALOG,
  resolveAmbience,
  resolveEffectiveAmbience,
  seasonForDate,
  splitAmbienceGlyphs,
} from '@/lib/ambience';

describe('resolveAmbience', () => {
  it('résout les jours fériés festifs depuis le calendrier (priorité absolue)', () => {
    expect(resolveAmbience('2026-07-14', { holidayName: '14 juillet' }).id).toBe('national');
    expect(resolveAmbience('2026-12-25', { holidayName: 'Jour de Noël' }).id).toBe('christmas');
    expect(resolveAmbience('2026-01-01', { holidayName: '1er janvier' }).id).toBe('new-year');
    expect(resolveAmbience('2026-04-06', { holidayName: 'Lundi de Pâques' }).id).toBe('easter');
    expect(resolveAmbience('2026-05-01', { holidayName: '1er mai' }).id).toBe('may-day');
    expect(resolveAmbience('2026-08-15', { holidayName: 'Assomption' }).id).toBe('assumption');
  });

  it('réserve les jours commémoratifs à une ambiance sobre, sans particules', () => {
    for (const [date, name, id] of [
      ['2026-05-08', '8 mai', 'victory'],
      ['2026-11-01', 'Toussaint', 'toussaint'],
      ['2026-11-11', '11 novembre', 'armistice'],
    ] as const) {
      const moment = resolveAmbience(date, { holidayName: name });
      expect(moment.id).toBe(id);
      expect(moment.kind).toBe('holiday-solemn');
      expect(moment.particles).toBe(false);
    }
  });

  it('traite un férié hors catalogue (ajout manuel) comme festif générique', () => {
    const moment = resolveAmbience('2026-06-09', { holidayName: 'Fête locale' });
    expect(moment.id).toBe('holiday-generic');
    expect(moment.kind).toBe('holiday-festive');
  });

  it('un férié prime sur les vacances scolaires et la saison', () => {
    expect(
      resolveAmbience('2026-07-14', {
        holidayName: '14 juillet',
        schoolHolidayName: 'Vacances d’été',
      }).id,
    ).toBe('national');
  });

  it('résout les jours spéciaux fixes sans contexte', () => {
    expect(resolveAmbience('2026-02-14').id).toBe('valentine');
    expect(resolveAmbience('2026-06-21').id).toBe('music');
    expect(resolveAmbience('2026-10-30').id).toBe('halloween');
    expect(resolveAmbience('2026-01-06').id).toBe('epiphany');
    expect(resolveAmbience('2026-08-30').id).toBe('back-to-school');
    expect(resolveAmbience('2026-12-31').id).toBe('new-year');
    expect(resolveAmbience('2026-07-14').id).toBe('national');
  });

  it('suit Pâques à sa date réelle chaque année', () => {
    // Pâques : 5 avril (2026), 28 mars (2027), 16 avril (2028).
    expect(resolveAmbience('2026-04-05').id).toBe('easter');
    expect(resolveAmbience('2027-03-28').id).toBe('easter');
    expect(resolveAmbience('2028-04-16').id).toBe('easter');
  });

  it('thématise les vacances scolaires par vacation', () => {
    expect(resolveAmbience('2026-02-15', { schoolHolidayName: 'Vacances d’hiver' }).id).toBe('school-winter');
    expect(resolveAmbience('2026-04-13', { schoolHolidayName: 'Vacances de printemps' }).id).toBe('school-spring');
    expect(resolveAmbience('2026-07-22', { schoolHolidayName: 'Vacances d’été' }).id).toBe('school-summer');
    expect(resolveAmbience('2026-10-22', { schoolHolidayName: 'Vacances de la Toussaint' }).id).toBe('school-autumn');
    // Pendant la fenêtre de Noël (repli fixe), le thème équivalent prime ;
    // la vacation « Vacances de Noël » s’exprime dès qu’elle déborde de la
    // fenêtre, p. ex. début janvier.
    expect(
      resolveAmbience('2026-12-22', { schoolHolidayName: 'Vacances de Noël' }).id,
    ).toBe('christmas');
    expect(
      resolveAmbience('2027-01-04', { schoolHolidayName: 'Vacances de Noël' }).id,
    ).toBe('school-christmas');
    // Le jour spécial (31 octobre) prime sur la vacation de Toussaint.
    expect(
      resolveAmbience('2026-10-31', { schoolHolidayName: 'Vacances de la Toussaint' }).id,
    ).toBe('halloween');
  });

  it('suit les bornes des saisons astronomiques', () => {
    expect(resolveAmbience('2026-03-19').id).toBe('winter');
    expect(resolveAmbience('2026-03-20').id).toBe('spring');
    expect(resolveAmbience('2026-06-20').id).toBe('spring');
    expect(resolveAmbience('2026-09-22').id).toBe('summer');
    expect(resolveAmbience('2026-09-23').id).toBe('autumn');
    expect(resolveAmbience('2026-12-19').id).toBe('autumn');
    // Du 20 au 31 décembre, la fenêtre de Noël et du nouvel an couvrent la
    // fin de l’automne — l’hiver « nu » commence début janvier.
    expect(resolveAmbience('2027-01-15').id).toBe('winter');
  });
});

describe('personnalisation des ambiances', () => {
  it('retombe sur la saison du jour quand un moment est coupé', () => {
    expect(
      resolveEffectiveAmbience('2026-10-30', {}, { halloween: { enabled: false } })?.id,
    ).toBe('autumn');
    expect(
      resolveEffectiveAmbience('2026-12-25', { holidayName: 'Jour de Noël' }, { christmas: { enabled: false } })?.id,
    ).toBe('winter');
  });

  it('éteint l’ambiance quand la saison elle-même est coupée', () => {
    expect(
      resolveEffectiveAmbience('2026-10-30', {}, {
        halloween: { enabled: false },
        autumn: { enabled: false },
      }),
    ).toBeNull();
    expect(
      resolveEffectiveAmbience('2026-07-20', {}, { summer: { enabled: false } }),
    ).toBeNull();
  });

  it('applique emojis et couleur personnalisés', () => {
    const moment = resolveEffectiveAmbience(
      '2026-12-25',
      { holidayName: 'Jour de Noël' },
      { christmas: { enabled: true, glyphs: ['🎁', '🕯️'], accent: '#c026d3' } },
    );
    expect(moment).not.toBeNull();
    if (moment) {
      expect(moment.glyphs).toEqual(['🎁', '🕯️']);
      expect(moment.palette.accent).toBe('#c026d3');
      expect(moment.palette.hairline).toContain('rgba(192, 38, 211');
      expect(moment.palette.wash[0]).toBe('rgba(192, 38, 211, 0.08)');
    }
  });

  it('garde un moment sobre sans particules malgré la personnalisation', () => {
    const moment = resolveEffectiveAmbience(
      '2026-11-11',
      { holidayName: '11 novembre' },
      { armistice: { enabled: true, glyphs: ['🕊️'], accent: '#3b5bd8' } },
    );
    expect(moment).not.toBeNull();
    if (moment) {
      expect(moment.particles).toBe(false);
      expect(moment.palette.accent).toBe('#3b5bd8');
    }
  });

  it('sans réglages, le moment effectif est le moment résolu', () => {
    expect(resolveEffectiveAmbience('2026-07-14', { holidayName: '14 juillet' })?.id).toBe('national');
    expect(resolveEffectiveAmbience('2026-01-15')?.id).toBe('winter');
  });

  it('décompose une saisie libre en emojis', () => {
    expect(splitAmbienceGlyphs('🎁 🕯️✨ joyeux')).toEqual(['🎁', '🕯️', '✨']);
    expect(splitAmbienceGlyphs('')).toEqual([]);
  });

  it('expose la saison du jour directement', () => {
    expect(seasonForDate('2026-08-16').id).toBe('summer');
    expect(seasonForDate('2026-12-05').id).toBe('autumn');
  });
});

describe('catalogue des ambiances', () => {
  it('expose des identifiants uniques et des palettes complètes', () => {
    const ids = new Set(AMBIENCE_CATALOG.map((moment) => moment.id));
    expect(ids.size).toBe(AMBIENCE_CATALOG.length);
    for (const moment of AMBIENCE_CATALOG) {
      expect(moment.label.length).toBeGreaterThan(0);
      expect(moment.palette.wash).toHaveLength(2);
      expect(moment.palette.hairline).toContain('linear-gradient');
      expect(moment.motion.duration[0]).toBeLessThan(moment.motion.duration[1]);
      if (moment.particles) {
        expect(moment.glyphs.length).toBeGreaterThan(0);
        expect(moment.intensity).toBeGreaterThanOrEqual(0.4);
        expect(moment.intensity).toBeLessThanOrEqual(1.4);
      }
    }
  });

  it('garde un rendu déterministe pour une même date et un même contexte', () => {
    const a = resolveAmbience('2026-12-25', { holidayName: 'Jour de Noël' });
    const b = resolveAmbience('2026-12-25', { holidayName: 'Jour de Noël' });
    expect(a.id).toBe(b.id);
    expect(a.palette).toEqual(b.palette);
  });
});
