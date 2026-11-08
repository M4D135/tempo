import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { resolveFeatureConfiguration } from '@/server/domain/feature-configuration';
import { FeatureSettings } from '@/app/(app)/admin/fonctionnalites/feature-settings';
import { MyOperations, ManagedOperations } from '@/components/operations-overview';

vi.mock('@/app/(app)/admin/fonctionnalites/actions', () => ({ saveFeatureConfigurationAction: vi.fn() }));

describe('présentation des fonctionnalités', () => {
  it('rend les choix non interactifs avant hydratation et les réglages métier accessibles', () => {
    const data = { scope: 'TEAM' as const, organization: { id: 'org', name: 'Entreprise' }, team: { id: 'team', name: 'Atelier' }, version: 0, organizationVersion: 0, canManage: true as const,
      features: resolveFeatureConfiguration({ teamId: 'team', organizationValues: { attendance: false } }).features, warnings: [] };
    const html = renderToStaticMarkup(createElement(FeatureSettings, { data }));
    expect(html).toContain('<fieldset disabled="" aria-label="Choix des fonctionnalités"');
    expect(html).toContain('Pointage uniquement');
    expect(html).toContain('Désactivé par l’entreprise');
    expect(html).toContain('/admin/badgeuses?teamId=team');
    expect(html).toContain('/admin/equipes/team/organisation');
    expect(html).toContain('Hériter de l’entreprise');
    expect(html).toContain('Réglage commun à toute l’entreprise');
  });
  it('retire les liens courants désactivés du widget personnel', () => {
    const html = renderToStaticMarkup(createElement(MyOperations, { data: { shifts: [], exchanges: 0, clock: null }, features: { attendance: true, team_planning: false } }));
    expect(html).toContain('Ma badgeuse');
    expect(html).not.toContain('Tous mes horaires');
    expect(html).not.toContain('Vos prochains créneaux');
    expect(renderToStaticMarkup(createElement(MyOperations, { data: { shifts: [], exchanges: 0, clock: null }, features: { attendance: false, team_planning: false } }))).toBe('');
  });
  it('garde une entrée pour terminer une présence déjà ouverte malgré la désactivation', () => {
    const html = renderToStaticMarkup(createElement(MyOperations, { data: { shifts: [], exchanges: 0, clock: { teamId: 'team', teamName: 'Atelier', workDate: '2030-01-02', state: 'WORKING', lastPoint: { kind: 'IN', at: '2030-01-02T08:00:00.000Z' }, timeZone: 'Europe/Paris', asOf: '2030-01-02T09:00:00.000Z' } }, features: { attendance: false, team_planning: false } }));
    expect(html).toContain('Terminer mon service');
    expect(html).toContain('En service');
    expect(html).not.toContain('Tous mes horaires');
  });
  it('garde les corrections engagées dans le suivi responsable', () => {
    const features = { attendance: false, team_planning: false, shift_swaps: false };
    expect(renderToStaticMarkup(createElement(ManagedOperations, { data: { drafts: 0, exchanges: 0, corrections: 0 }, features }))).toBe('');
    const html = renderToStaticMarkup(createElement(ManagedOperations, { data: { drafts: 0, exchanges: 0, corrections: 2 }, features }));
    expect(html).toContain('Suivi d’équipe');
    expect(html).toContain('2 corrections');
    expect(html).not.toContain('Planning &amp; couverture');
  });
});
