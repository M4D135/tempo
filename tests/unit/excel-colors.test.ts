import { describe, expect, it } from 'vitest';
import { DEFAULT_INDEXED_COLORS, applyTint, parseThemePalette, resolveExcelColor } from '@/server/domain/excel-colors';

const scheme = (slots: Record<string, string>) => `<?xml version="1.0"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="Synthétique">${
  Object.entries(slots).map(([slot, inner]) => `<a:${slot}>${inner}</a:${slot}>`).join('')
}</a:clrScheme></a:themeElements></a:theme>`;
const office = {
  dk1: '<a:sysClr val="windowText" lastClr="000000"/>', lt1: '<a:sysClr val="window" lastClr="FFFFFF"/>',
  dk2: '<a:srgbClr val="1F497D"/>', lt2: '<a:srgbClr val="EEECE1"/>', accent1: '<a:srgbClr val="4F81BD"/>',
  accent2: '<a:srgbClr val="C0504D"/>', accent3: '<a:srgbClr val="9BBB59"/>', accent4: '<a:srgbClr val="8064A2"/>',
  accent5: '<a:srgbClr val="4BACC6"/>', accent6: '<a:srgbClr val="F79646"/>', hlink: '<a:srgbClr val="0000FF"/>',
  folHlink: '<a:srgbClr val="800080"/>',
};

describe('couleurs de fond Excel', () => {
  it('range les couleurs du thème dans l’ordre des index de SpreadsheetML (fond 1 en tête)', () => {
    expect(parseThemePalette(scheme(office))).toEqual([
      'FFFFFF', '000000', 'EEECE1', '1F497D', '4F81BD', 'C0504D', '9BBB59', '8064A2', '4BACC6', 'F79646', '0000FF', '800080',
    ]);
  });

  it('refuse un thème incomplet ou illisible plutôt que de compléter au hasard', () => {
    const incomplete = Object.fromEntries(Object.entries(office).filter(([slot]) => slot !== 'accent6'));
    expect(parseThemePalette(scheme(incomplete))).toBeNull();
    expect(parseThemePalette('<a:theme><a:clrScheme>')).toBeNull();
    expect(parseThemePalette('')).toBeNull();
  });

  it('applique la teinte comme Excel : assombrir puis éclaircir la luminance', () => {
    expect(applyTint('FFFFFF', -0.1499984740745262)).toBe('D9D9D9');
    expect(applyTint('4F81BD', 0.3999755851924192)).toBe('95B3D7');
    expect(applyTint('000000', 0.5)).toBe('808080');
    expect(applyTint('4F81BD', 0)).toBe('4F81BD');
  });

  it('résout ARGB, thème et palette indexée, et rend null quand il faudrait deviner', () => {
    const context = { theme: parseThemePalette(scheme(office)), customIndexedPalette: false };
    expect(resolveExcelColor({ argb: 'FF00b050' }, context)).toBe('00B050');
    expect(resolveExcelColor({ argb: '00B050' }, context)).toBe('00B050');
    expect(resolveExcelColor({ theme: 4 }, context)).toBe('4F81BD');
    expect(resolveExcelColor({ theme: 0, tint: -0.1499984740745262 }, context)).toBe('D9D9D9');
    expect(resolveExcelColor({ indexed: 10 }, context)).toBe('FF0000');
    expect(resolveExcelColor({ indexed: 64 }, context)).toBe('000000');
    expect(DEFAULT_INDEXED_COLORS).toHaveLength(66);
    expect(resolveExcelColor({ theme: 12 }, context)).toBeNull();
    expect(resolveExcelColor({ theme: 4 }, { theme: null, customIndexedPalette: false })).toBeNull();
    expect(resolveExcelColor({ indexed: 10 }, { ...context, customIndexedPalette: true })).toBeNull();
    expect(resolveExcelColor({ indexed: 70 }, context)).toBeNull();
    expect(resolveExcelColor({ argb: 'FFF' }, context)).toBeNull();
    expect(resolveExcelColor({}, context)).toBeNull();
  });
});
