import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DOCUMENT_SUMMARIES, getDocument } from '@/docs/registry';
import type { DocBlock, DocDocument } from '@/docs/types';

// Textes « prose » d’un document (on exclut les blocs de code, qui peuvent
// légitimement contenir ports et identifiants techniques).
function proseTexts(doc: DocDocument): string[] {
  const texts: string[] = [doc.label, doc.audience, doc.summary];
  for (const section of doc.sections) {
    texts.push(section.title);
    for (const block of section.blocks) {
      texts.push(...proseTextsOfBlock(block));
    }
  }
  return texts;
}

function proseTextsOfBlock(block: DocBlock): string[] {
  switch (block.kind) {
    case 'p':
      return [block.text];
    case 'list':
      return [...block.items];
    case 'table':
      return [...block.headers, ...block.rows.flat()];
    case 'callout':
      return [block.title ?? '', block.text];
    case 'image':
      return [block.alt, block.caption ?? ''];
    default:
      return [];
  }
}

function imageSources(doc: DocDocument): string[] {
  return doc.sections
    .flatMap((section) => section.blocks)
    .filter((block): block is Extract<DocBlock, { kind: 'image' }> => block.kind === 'image')
    .map((block) => block.src);
}

describe('qualité du contenu de la documentation', () => {
  it('couvre exactement les neuf documents attendus, dans cet ordre', () => {
    expect(DOCUMENT_SUMMARIES.map((d) => d.slug)).toEqual([
      'readme',
      'guide-utilisateurs',
      'guide-administration',
      'guide-developpement',
      'architecture',
      'business-rules',
      'security',
      'maintenance',
      'deployment',
    ]);
  });

  it('ne contient ni année ni nom de personne (documentation intemporelle)', async () => {
    for (const summary of DOCUMENT_SUMMARIES) {
      const doc = await getDocument(summary.slug);
      for (const text of proseTexts(doc)) {
        // 127.0.0.1:2019 = API locale de Caddy (port, pas une année).
        const neutralized = text.replaceAll('127.0.0.1:2019', '«caddy-admin»');
        expect(neutralized, `"${text}" (${doc.slug})`).not.toMatch(/\b(19|20)\d{2}\b/);
        expect(neutralized, `"${text}" (${doc.slug})`).not.toMatch(/\bDavid\b/i);
      }
    }
  });

  it('ne référence que des captures d’écran réellement présentes', async () => {
    for (const summary of DOCUMENT_SUMMARIES) {
      const doc = await getDocument(summary.slug);
      for (const src of imageSources(doc)) {
        expect(src).toMatch(/^\/screenshots\//);
        const file = join(process.cwd(), 'public', src.replace(/^\//, ''));
        expect(existsSync(file), `${doc.slug} référence ${src} qui n’existe pas`).toBe(true);
      }
    }
  });

  it('utilise des identifiants de section uniques au sein de chaque document', async () => {
    for (const summary of DOCUMENT_SUMMARIES) {
      const doc = await getDocument(summary.slug);
      const ids = doc.sections.map((section) => section.id);
      expect(new Set(ids).size, `${doc.slug} a des ancres dupliquées`).toBe(ids.length);
    }
  });
});
