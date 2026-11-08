import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LED_APPEARANCE,
  LED_BANNER_HEIGHTS,
  LED_FONT_FAMILIES,
  normalizeDailyMessageAppearance,
  normalizeHexColor,
} from '@/server/domain/daily-messages';
import { resolveLedStyle } from '@/app/(app)/accueil/daily-message-led';

describe('apparence du bandeau LED — validation', () => {
  it('normalise les couleurs hexadécimales, forme courte incluse', () => {
    expect(normalizeHexColor('  #A1B2C3 ')).toBe('#a1b2c3');
    expect(normalizeHexColor('#abc')).toBe('#aabbcc');
    expect(normalizeHexColor(null)).toBeNull();
    expect(() => normalizeHexColor('#12g45z')).toThrowError(/Couleur invalide/);
    expect(() => normalizeHexColor('rouge')).toThrowError(/Couleur invalide/);
  });

  it('applique les défauts historiques sans personnalisation', () => {
    expect(normalizeDailyMessageAppearance(null)).toEqual(DEFAULT_LED_APPEARANCE);
    expect(normalizeDailyMessageAppearance({ fontScale: 100 })).toEqual(DEFAULT_LED_APPEARANCE);
  });

  it('borne le corps de police entre 70 et 160 %', () => {
    expect(normalizeDailyMessageAppearance({ fontScale: 130 }).fontScale).toBe(130);
    expect(() => normalizeDailyMessageAppearance({ fontScale: 69 })).toThrowError(/corps de police/);
    expect(() => normalizeDailyMessageAppearance({ fontScale: 161 })).toThrowError(/corps de police/);
    expect(() => normalizeDailyMessageAppearance({ fontScale: 95.5 })).toThrowError(/corps de police/);
  });

  it('rejette familles et hauteurs inconnues', () => {
    expect(() => normalizeDailyMessageAppearance({ fontFamily: 'COMIC' as never })).toThrowError(/Police/);
    expect(() => normalizeDailyMessageAppearance({ height: 'XL' as never })).toThrowError(/Hauteur/);
    expect(LED_FONT_FAMILIES).toContain('ROUNDED');
    expect(LED_BANNER_HEIGHTS).toContain('LARGE');
  });
});

describe('apparence du bandeau LED — résolution au rendu', () => {
  const base = { teamColor: '#5B5BD6' };

  it('sans apparence, garde l’encre calculée et le dégradé sombre historique', () => {
    const style = resolveLedStyle(base);
    expect(style['--led-ink']).toMatch(/^#[\da-f]{6}$/);
    expect(style['--led-bg-top']).toBeUndefined();
    expect(style['--led-min-height']).toBe('3.2rem');
    expect(style['--font-led']).toBeUndefined();
  });

  it('applique une paire lisible (texte clair sur fond foncé)', () => {
    const style = resolveLedStyle({
      ...base,
      appearance: { bgColor: '#101820', textColor: '#ffffff', fontScale: 140, height: 'LARGE' },
    });
    expect(style['--led-ink']).toBe('#ffffff');
    expect(style['--led-bg-top']).toBe('rgb(16 24 32)');
    expect(style['--led-bg-bottom']).toBe('rgb(9 13 18)');
    expect(style['--led-min-height']).toBe('4.2rem');
    expect(style['--led-font-scale']).toBe('1.4');
  });

  it('refuse une paire illisible et retombe sur l’encre calculée', () => {
    const style = resolveLedStyle({
      ...base,
      appearance: { bgColor: '#101820', textColor: '#0d1117' },
    });
    // Le fond perso reste appliqué, mais l'encre redevient lisible.
    expect(style['--led-ink']).not.toBe('#0d1117');
    expect(style['--led-bg-top']).toBe('rgb(16 24 32)');
  });

  it('posera la pile de police choisie, sauf pour SYSTEM', () => {
    expect(resolveLedStyle({
      ...base,
      appearance: { fontFamily: 'SERIF' },
    })['--font-led']).toContain('Georgia');
    expect(resolveLedStyle({
      ...base,
      appearance: { fontFamily: 'SYSTEM' },
    })['--font-led']).toBeUndefined();
  });
});
