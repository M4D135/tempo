// Constat U8 : cibles tactiles de 44 px, onglets nommés, focus d’étape.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('accessibilité des commandes', () => {
  it('garde des cibles de 44 px et des noms accessibles', () => {
    const editor = readFileSync('src/app/(app)/accueil/dashboard-editor.tsx', 'utf8');
    expect(editor.match(/h-11 w-11/g)?.length).toBe(3);
    expect(readFileSync('src/components/app-shell.tsx', 'utf8')).not.toMatch(/press h-9 w-9 rounded-control/);
    const year = readFileSync('src/app/(app)/calendrier/year-heatmap.tsx', 'utf8');
    expect(year).toContain('aria-label="Équipe"');
    expect(year).toContain('aria-label="Membres"');
    expect(year).toContain('onKeyDown={moveDayFocus}');
    expect(readFileSync('src/app/(app)/poser/wizard.tsx', 'utf8')).toContain('stepHeading.current?.focus()');
  });

  // Relecture croisée de la vague 3 (U8 appliqué au constat R3) : la croix de
  // la note de la badgeuse et les liens sous la demande de compte.
  it('garde des cibles de 44 px pour la note de la badgeuse et les liens des textes publics', () => {
    const hint = readFileSync('src/components/privacy-notice-hint.tsx', 'utf8');
    expect(hint).toMatch(/<button [^\n]*className="[^"]*inline-flex h-11 w-11[^"]*"[^\n]*aria-label="Masquer ce lien"/);
    expect(hint).not.toMatch(/h-8 w-8/);
    const request = readFileSync('src/app/(public)/demande-compte/page.tsx', 'utf8');
    expect(request).toMatch(/<LegalTextLinks [^>]*linkClassName="[^"]*inline-flex min-h-11 items-center/);
  });
});
