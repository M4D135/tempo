// Relecture croisée de la vague 3 (constat R3) : l'aide de saisie des textes
// publics annonçait « les liens https sont reconnus » alors qu'une adresse
// collée reste du texte ; seule la forme [libellé](https://…) crée un lien.
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { LegalTextForm } from '@/app/(app)/admin/textes-publics/legal-text-form';
import { LegalTextBody } from '@/components/legal-text';

vi.mock('@/app/(app)/admin/textes-publics/actions', () => ({ saveLegalTextAction: vi.fn() }));

const body = (text: string) => renderToStaticMarkup(createElement(LegalTextBody, { body: text }));

describe('aide de saisie des textes publics', () => {
  it('donne la syntaxe de lien qui fonctionne réellement', () => {
    const html = renderToStaticMarkup(createElement(LegalTextForm, { kind: 'privacy', label: 'Information', initialBody: '', placeholder: '' }));
    const help = /<p id="legal-text-privacy-aide"[^>]*>([^<]*)<\/p>/.exec(html)?.[1] ?? '';
    expect(help).not.toContain('liens https sont reconnus');
    const example = /\[[^\]]+\]\(https:\/\/[^)]+\)/.exec(help)?.[0];
    expect(example).toBeDefined();
    expect(body(`Voir ${example}.`)).toMatch(/<a [^>]*href="https:\/\/[^"]+"/);
    // L'aide prévient qu'une adresse seule reste du texte : c'est le rendu.
    expect(help).toContain('une adresse seule reste du texte');
    expect(body('Réclamation : https://exemple.fr/plaintes')).not.toContain('<a ');
  });

  it('montre un lien en exemple dans les deux modèles de saisie', () => {
    const page = readFileSync('src/app/(app)/admin/textes-publics/page.tsx', 'utf8');
    expect(page.match(/placeholder: '[^']*\[[^\]]+\]\(https:\/\/[^)]+\)[^']*'/g)).toHaveLength(2);
  });
});
