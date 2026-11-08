// Constat U5 : même texte côté serveur et navigateur, dans le fuseau donné.
import { describe, expect, it } from 'vitest';
import { formatInstant } from '@/lib/format-instant';

describe('instant formaté dans le fuseau de la personne', () => {
  it('ne dépend pas du fuseau du processus', () => {
    expect(formatInstant('2026-09-30T22:15:00Z', 'Europe/Paris', 'long')).toBe('1 oct. 2026, 00:15');
    expect(formatInstant('2026-09-30T22:15:00Z', 'UTC', 'long')).toBe('30 sept. 2026, 22:15');
    expect(formatInstant(new Date('2026-10-02T08:51:00Z'), 'Europe/Paris')).toBe('02/10/2026 10:51');
  });

  it('plus aucun formatage d’instant sans fuseau dans les trois écrans cités', async () => {
    const { readFileSync } = await import('node:fs');
    for (const file of ['src/app/(app)/messagerie/[id]/conversation-view.tsx', 'src/app/(app)/releve/handover-board.tsx', 'src/app/(app)/admin/competences/validity-manager.tsx']) {
      const source = readFileSync(file, 'utf8');
      expect(source).not.toMatch(/toLocaleString\('fr-FR', \{\s*day/);
      expect(source).not.toMatch(/Intl\.DateTimeFormat\('fr-FR', \{ dateStyle: 'short', timeStyle: 'short' \}\)/);
    }
  });
});
