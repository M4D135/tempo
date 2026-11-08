import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AmbienceBadge, AmbienceLayer } from '@/components/joy/ambience-layer';
import { AMBIENCE_MOMENTS } from '@/lib/ambience';

const css = readFileSync(new URL('../../src/app/globals.css', import.meta.url), 'utf8');
const editor = readFileSync(
  new URL('../../src/app/(app)/admin/ambiances/ambience-editor.tsx', import.meta.url),
  'utf8',
);

describe('AmbienceLayer', () => {
  it('dessine une ambiance graphique sans répandre les emojis dans le contenu', () => {
    const html = renderToStaticMarkup(createElement(AmbienceLayer, {
      moment: AMBIENCE_MOMENTS['back-to-school'],
    }));

    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('data-ambience-surface="page"');
    expect(html).toContain('ambience__wash');
    expect(html).toContain('ambience__halo');
    expect(html).toContain('ambience__arc');
    expect(html).not.toContain('ambience__p');
    expect(html).not.toContain('ambience__glyph');
    expect(html).not.toContain('✏️');
    expect(html).not.toContain('🍎');
    expect(html).not.toContain('📚');
    expect(html).not.toMatch(/(?:left|top|font-size):/);
  });

  it('expose une variante compacte et une intensité discrète pour le laboratoire', () => {
    const html = renderToStaticMarkup(createElement(AmbienceLayer, {
      moment: AMBIENCE_MOMENTS.summer,
      density: 'subtle',
      surface: 'preview',
    }));

    expect(html).toContain('data-ambience-surface="preview"');
    expect(html).toContain('data-ambience-density="subtle"');
    expect(html).not.toContain('☀️');
    expect(html).not.toContain('🐚');
    expect(html).not.toContain('🌊');
  });

  it('présente le moment dans une pastille vectorielle stable, sans motif emoji', () => {
    const html = renderToStaticMarkup(createElement(AmbienceBadge, {
      moment: AMBIENCE_MOMENTS['back-to-school'],
    }));

    expect(html).toContain('data-ambience-badge="back-to-school"');
    expect(html).toContain('ambience-badge__mark');
    expect(html).toContain('<svg');
    expect(html).toContain('Rentrée');
    expect(html).not.toContain('✏️');
    expect(html).not.toContain('🍎');
    expect(html).not.toContain('📚');
  });

  it('borne la couche, retire les anciennes animations et nettoie le réglage admin', () => {
    expect(css).toMatch(/\.ambience\s*\{[\s\S]*?height:\s*clamp\(10rem, 24vw, 14rem\)/);
    expect(css).toContain('contain: paint');
    expect(css).toContain('(max-width: 40rem)');
    expect(css).toContain('(forced-colors: active)');
    expect(css).toContain('.ambience-badge');
    expect(css).not.toContain('.ambience__p');
    expect(css).not.toContain('@keyframes amb-');
    expect(editor).not.toContain('Emojis des particules');
    expect(editor).toContain('ne traverse jamais les contenus');
    expect(editor).toContain('<AmbienceBadge moment={preview} />');
  });
});
