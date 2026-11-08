import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// R7 — fiche compte : la case « Contrat temporaire » est rangée avec l'emploi
// et le rattachement, porte le texte d'aide convenu, et la liste des comptes
// montre le statut. Le parcours complet est vérifié dans
// tests/e2e/admin-temporary-contract.spec.ts.

const manager = () => readFileSync(resolve(process.cwd(), 'src/app/(app)/admin/utilisateurs/user-manager.tsx'), 'utf8');

const fieldset = (source: string, legend: string) => {
  const start = source.indexOf(`>${legend}</legend>`);
  expect(start, `fieldset « ${legend} »`).toBeGreaterThan(-1);
  return source.slice(start, source.indexOf('</fieldset>', start));
};

describe('contrat temporaire dans l’administration des comptes', () => {
  it('range la case avec l’emploi et le rattachement, avec le texte d’aide convenu', () => {
    const source = manager();
    const employment = fieldset(source, 'Emploi et rattachement');
    expect(employment).toContain('name="temporaryContract"');
    expect(employment).toContain('Repère discret dans le calendrier, visible par les responsables et l’administration');
    expect(employment).toContain('aria-describedby="u-temporary-contract-help"');
    for (const field of ['name="primaryTeamId"', 'name="managerId"', 'name="workScheduleId"', 'name="siteId"']) {
      expect(employment).toContain(field);
    }
    expect(fieldset(source, 'Accès et responsabilités')).not.toContain('temporaryContract');
    expect(source).not.toContain('Affiche un repère discret à côté du nom dans le calendrier');
  });

  it('montre le statut dans la liste et propose un filtre accessible', () => {
    const source = manager();
    expect(source).toContain('{u.temporaryContract && <Pill tone="neutral">Contrat temporaire</Pill>}');
    expect(source).toContain('aria-pressed={showOnlyTemporary}');
    expect(source).toContain('(!showOnlyTemporary || u.temporaryContract)');
  });

  it('garde la saisie après un refus : pas de réinitialisation automatique du formulaire', () => {
    const source = manager();
    expect(source).toContain('onSubmit={handleSubmit}');
    expect(source).not.toMatch(/<form[^>]*\saction=\{/);
  });

  it('éteint le filtre « Contrat temporaire » quand le dernier compte concerné disparaît', () => {
    const source = manager();
    // Constat D7 : l'état du filtre est réinitialisé dès qu'il ne reste aucun
    // compte temporaire — il ne se réactive pas tout seul à la création du
    // prochain compte, qui masquerait le reste de la liste.
    expect(source).toContain('if (onlyTemporary && temporaryCount === 0) setOnlyTemporary(false);');
    expect(source).toContain('temporaryFilterActive({ onlyTemporary, temporaryCount })');
    expect(source).toContain("import { temporaryFilterActive } from '@/server/domain/temporary-contract';");
  });
});
