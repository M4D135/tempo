// Divers du rapport F (§11 à §13).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(path, 'utf8');

describe('divers de l’interface', () => {
  it('ouvre l’équipe principale par défaut sur les quatre pages d’équipe', () => {
    for (const path of ['src/app/(app)/releve/page.tsx', 'src/app/(app)/planning-equipe/page.tsx', 'src/app/(app)/planning-equipe/echanges/page.tsx', 'src/app/(app)/planning-equipe/equite/page.tsx']) {
      expect(read(path)).toMatch(/teams\.find\(\(team\) => team\.id === (actor|user)\.primaryTeamId\) \?\? teams\[0\]/);
    }
  });

  it('filtre les vacances scolaires de l’accueil par fonctionnalité et zone', () => {
    const home = read('src/app/(app)/accueil/page.tsx');
    expect(home).toContain('featureAccess.organization.school_holidays');
    expect(home).toMatch(/zone: schoolZone/);
  });

  it('clés uniques, métadonnées et atelier d’avatar différé', () => {
    expect(read('src/app/(app)/calendrier/year-heatmap.tsx')).not.toContain('key="blank"');
    expect(read('src/app/(app)/projection-equipe/page.tsx')).toContain('export const metadata');
    expect(read('src/app/(app)/admin/periode-conges/page.tsx')).toContain('export const metadata');
    expect(read('src/app/(app)/profil/avatar-picker.tsx')).toMatch(/dynamic\(\(\) => import\('@\/components\/avatar-studio'\)/);
  });
});
