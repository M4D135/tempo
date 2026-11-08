import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AnimatedNumber, animatedNumberFrame } from '@/components/joy/AnimatedNumber';

describe('compteur animé des soldes (constat U1)', () => {
  it('rend côté serveur la valeur exacte au format décimal français, pas 0', () => {
    const html = renderToStaticMarkup(createElement(AnimatedNumber, { value: 24.5 }));
    expect(html).toContain('>24,5<');
    expect(html).not.toContain('>0<');
  });
  it('termine l’animation sur la valeur exacte, sans arrondi à l’entier', () => {
    expect(animatedNumberFrame(24.5, 1)).toBe('24,5');
    expect(animatedNumberFrame(-1.5, 1)).toBe('-1,5');
    expect(animatedNumberFrame(12, 1)).toBe('12');
  });
  it('n’affiche pendant la course que des demi-jours, avec le même formateur', () => {
    for (const progress of [0, 0.1, 0.37, 0.8, 0.99]) expect(animatedNumberFrame(24.5, progress)).toMatch(/^\d+(,5)?$/);
    expect(animatedNumberFrame(24.5, 0)).toBe('0');
  });
});
