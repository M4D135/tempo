import { describe, expect, it } from 'vitest';
import { isValidElement, type ReactElement } from 'react';
import { inlineText } from '@/docs/inline';
import { DOCUMENT_SUMMARIES, getDocument } from '@/docs/registry';
import type { DocBlock } from '@/docs/types';

function elementOf(node: unknown): ReactElement<Record<string, unknown>> {
  if (!isValidElement(node)) {
    throw new Error('le token rendu n’est pas un élément React');
  }
  return node as ReactElement<Record<string, unknown>>;
}

function inlineTextsOfBlock(block: DocBlock): string[] {
  switch (block.kind) {
    case 'p':
      return [block.text];
    case 'list':
      return [...block.items];
    case 'table':
      return [...block.headers, ...block.rows.flat()];
    case 'callout':
      return block.title ? [block.title, block.text] : [block.text];
    default:
      return [];
  }
}

describe('rendu inline de la documentation', () => {
  it('laisse intact un texte sans marqueur', () => {
    const nodes = inlineText('Texte simple sans aucun marqueur.');
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toBe('Texte simple sans aucun marqueur.');
  });

  it('extrait le code inline `…` en élément <code>', () => {
    const nodes = inlineText('Lancez `npm test` puis regardez.');
    expect(nodes).toHaveLength(3);
    expect(nodes[0]).toBe('Lancez ');
    const code = elementOf(nodes[1]);
    expect(code.type).toBe('code');
    expect(code.props.children).toBe('npm test');
    expect(nodes[2]).toBe(' puis regardez.');
  });

  it('extrait le gras **…** en élément <strong>', () => {
    const nodes = inlineText('Un mot **important** ici.');
    expect(nodes).toHaveLength(3);
    const bold = elementOf(nodes[1]);
    expect(bold.type).toBe('strong');
    expect(bold.props.children).toBe('important');
  });

  it('extrait un lien markdown en élément <a> sûr', () => {
    const nodes = inlineText('Voir [la doc](https://example.fr/page) ensuite.');
    expect(nodes).toHaveLength(3);
    const link = elementOf(nodes[1]);
    expect(link.type).toBe('a');
    expect(link.props.href).toBe('https://example.fr/page');
    expect(link.props.children).toBe('la doc');
    expect(String(link.props.rel)).toContain('noreferrer');
  });

  it('termine sur plusieurs marqueurs dans un même texte', () => {
    const nodes = inlineText('`a` puis **b** puis [c](https://example.fr) et `d`');
    // code a, sep, strong b, sep, lien c, sep, code d : 7 tokens
    expect(nodes).toHaveLength(7);
  });

  it('termine sur tous les textes de tous les documents réels (régression boucle infinie)', async () => {
    for (const summary of DOCUMENT_SUMMARIES) {
      const doc = await getDocument(summary.slug);
      for (const section of doc.sections) {
        for (const block of section.blocks) {
          for (const text of inlineTextsOfBlock(block)) {
            expect(inlineText(text).length).toBeGreaterThan(0);
          }
        }
      }
    }
  });
});
