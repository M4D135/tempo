import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

describe('commentaire de demande facultatif', () => {
  it('ne bloque jamais le parcours de saisie', () => {
    const wizard = read('src/app/(app)/poser/wizard.tsx');
    expect(wizard).toContain('Commentaire pour le responsable');
    expect(wizard).toContain('(facultatif)');
    expect(wizard).not.toContain('commentMissing');
    expect(wizard).not.toContain('aria-required');
  });

  it('ignore les anciens drapeaux requireComment côté serveur', () => {
    const service = read('src/server/services/leave-requests.ts');
    expect(service).not.toContain('policy?.requireComment');
    expect(service).not.toContain('Un commentaire est requis pour ce type d’absence.');
  });

  it('accepte aussi null via l’API pour effacer explicitement les deux motifs', () => {
    const route = read('src/app/api/v1/leave-requests/route.ts');
    expect(route).toContain(
      'publicComment: z.string().max(2000).nullable().optional()',
    );
    expect(route).toContain(
      'privateReason: z.string().max(2000).nullable().optional()',
    );
  });

  it('ne permet plus de réactiver cette obligation dans les politiques', () => {
    const editor = read('src/app/(app)/admin/types/type-editor.tsx');
    const actions = read('src/app/(app)/admin/actions.ts');
    expect(editor).not.toContain('Commentaire obligatoire');
    expect(actions).toContain('requireComment: false');
  });
});
