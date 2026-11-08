// Lot 17 (suite du constat X4) : rendu du bandeau de supervision des tâches.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { JobHealthBanner } from '@/components/job-health-banner';

const render = (banner: Parameters<typeof JobHealthBanner>[0]['banner']) => renderToStaticMarkup(createElement(JobHealthBanner, { banner }));

describe('bandeau de supervision des tâches', () => {
  it('ne rend rien sans droit, sans alerte ou sur une table vide', () => {
    expect(render(null)).toBe('');
    expect(render({ alerts: [], unavailable: false })).toBe('');
  });

  it('nomme la tâche, dit depuis quand et quoi faire, en alerte forte pour un échec', () => {
    const html = render({ unavailable: false, alerts: [
      { job: 'accrual', severity: 'danger', title: 'Tâche « Acquisition mensuelle des droits » : en échec', detail: 'En échec depuis le 1 oct. 2026, 01:31.', action: 'Relancez-la (systemctl --user start tempo-accrual.service).' },
      { job: 'reminders', severity: 'warning', title: 'Tâche « Rappels quotidiens » : pas exécutée à l’heure prévue', detail: 'Prévue le 5 oct. 2026, 08:00.', action: 'Vérifiez son minuteur.' },
    ] });
    expect(html).toContain('2 tâches planifiées demandent votre attention');
    expect(html).toContain('role="alert"');
    expect(html).toContain('bg-danger-soft');
    expect(html).toContain('Tâche « Acquisition mensuelle des droits » : en échec');
    expect(html).toContain('depuis le 1 oct. 2026');
    expect(html).toContain('systemctl --user start tempo-accrual.service');
    expect(html).not.toMatch(/conform/i);
  });

  it('dit quand l’état ne peut pas être lu', () => {
    expect(render({ alerts: [], unavailable: true })).toContain('État des tâches planifiées indisponible');
  });
});
