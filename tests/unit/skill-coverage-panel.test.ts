import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SkillCoveragePanel } from '@/app/(app)/pilotage/skill-coverage-panel';
import type { PilotageSkillWindow } from '@/server/domain/pilotage-skills';

const slot: PilotageSkillWindow['slots'][number] = {
  skillId: 'critical', skillName: 'Astreinte', date: '2026-09-07', half: 'AFTERNOON',
  teamIds: ['team-a'], required: 1, available: 0, tentative: 1, confirmedBelow: false,
};
function render(window: PilotageSkillWindow, canViewCalendar = true) {
  return renderToStaticMarkup(createElement(SkillCoveragePanel, {
    window, teams: [{ id: 'team-a', name: 'Équipe A' }], start: '2026-09-07', end: '2026-09-20', canViewCalendar,
  }));
}

describe('panneau des compétences à sécuriser', () => {
  it('explique le périmètre, la disponibilité sous réserve et le créneau lié', () => {
    const html = render({ evaluatedSkills: 1, evaluatedHalves: 20, slots: [slot] });
    expect(html).toContain('aria-label="Compétences à sécuriser"');
    expect(html).toContain('Sous réserve des demandes');
    expect(html).toContain('Les relais hors de votre périmètre ne sont pas comptés');
    expect(html).toContain('si toutes les demandes en attente sont pré-validées');
    expect(html).toContain('après-midi');
    expect(html).toContain('equipe=team-a');
    expect(html).toContain('ancre=2026-09-07');
  });

  it('distingue un déficit confirmé et n’expose aucun lien calendrier sans permission', () => {
    const html = render({ evaluatedSkills: 1, evaluatedHalves: 20, slots: [{ ...slot, tentative: 0, confirmedBelow: true }] }, false);
    expect(html).toContain('Déficit confirmé');
    expect(html).not.toContain('href=');
  });

  it('ne présente pas une couverture validée si aucune compétence ni aucun créneau n’a été évalué', () => {
    expect(render({ evaluatedSkills: 0, evaluatedHalves: 0, slots: [] })).toContain('La couverture des compétences n’est pas évaluée');
    expect(render({ evaluatedSkills: 1, evaluatedHalves: 0, slots: [] })).toContain('Aucun créneau de travail à évaluer');
    expect(render({ evaluatedSkills: 1, evaluatedHalves: 20, slots: [] })).toContain('Aucun déficit détecté pour les compétences évaluées');
  });

  it('conserve les vigilances au-delà des huit premières et échappe les libellés', () => {
    const slots = Array.from({ length: 9 }, (_, index) => ({ ...slot, skillId: String(index), skillName: index === 8 ? '<script>synthetic</script>' : `Compétence ${index}` }));
    const html = render({ evaluatedSkills: 9, evaluatedHalves: 180, slots });
    expect(html).toContain('<details');
    expect(html).toContain('Afficher la dernière vigilance');
    expect(html).toContain('&lt;script&gt;synthetic&lt;/script&gt;');
    expect(html).not.toContain('<script>synthetic');
  });
});
