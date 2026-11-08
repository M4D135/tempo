import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

describe('nom de famille facultatif dans l’administration', () => {
  it('accepte une valeur vide côté serveur', () => {
    const actions = read('src/app/(app)/admin/actions.ts');
    expect(actions).toContain("lastName: z.string().trim().max(80)");
    expect(actions).not.toContain("lastName: z.string().trim().min(1, 'Nom requis.')");
  });

  it('ne marque pas le champ comme obligatoire dans le formulaire', () => {
    const manager = read('src/app/(app)/admin/utilisateurs/user-manager.tsx');
    expect(manager).toContain('Nom <span className="font-normal text-muted">(facultatif)</span>');
    expect(manager).not.toMatch(/id="u-last"[^>]*\srequired/);
  });
});
