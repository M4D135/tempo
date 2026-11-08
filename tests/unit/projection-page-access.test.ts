import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('accès à la projection équipe', () => {
  it('redirige proprement une permission absente sans transformer le refus en erreur 500', () => {
    const page = readFileSync(
      resolve(process.cwd(), 'src/app/(app)/projection-equipe/page.tsx'),
      'utf8',
    );

    expect(page).toContain("import { redirect } from 'next/navigation';");
    expect(page).toContain("if (!(await checkPermission(user.id, 'projection.view.team'))) redirect('/accueil');");
    expect(page).not.toContain("throw new Error('Accès refusé.')");
  });
});
