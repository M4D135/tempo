// Décision 4 (constat de déploiement du 04/10/2026) : tout fichier de public/
// est servi sans connexion. Les copies Markdown archivées de la documentation,
// plus lues depuis que src/docs les remplace, y exposaient notamment l'audit de
// sécurité et la procédure de déploiement ; elles ont été retirées. La documentation vit dans src/docs (centre de
// documentation, derrière la connexion) et docs/ (mainteneurs, hors build).
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]));
}

describe('ressources publiques', () => {
  it('ne servent aucun document Markdown', () => {
    const markdown = files('public')
      .filter((path) => /\.(md|markdown)$/i.test(path))
      .map((path) => relative('public', path));
    expect(markdown, 'documentation servie sans connexion : la retirer de public/').toEqual([]);
  });
});
