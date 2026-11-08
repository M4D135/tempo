import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DailyMessageManager,
  type EditableDailyMessage,
  type EditableDailyMessageTeam,
} from '@/app/(app)/admin/messages-du-jour/daily-message-manager';

const refresh = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh }),
}));

vi.mock('@/app/(app)/admin/messages-du-jour/actions', () => ({
  applyDailyMessageConfigToAllTeamsAction: vi.fn(),
  broadcastDailyMessageAction: vi.fn(),
  createDailyMessageAction: vi.fn(),
  deleteDailyMessageAction: vi.fn(),
  saveDailyMessageConfigAction: vi.fn(),
  saveSharedDailyMessageConfigAction: vi.fn(),
  setDailyMessagesEnabledAction: vi.fn(),
  updateDailyMessageAction: vi.fn(),
}));

const teams: EditableDailyMessageTeam[] = [
  {
    id: 'team-a',
    name: 'Équipe A',
    color: '#2563eb',
    dailyMessageConfig: null,
  },
  {
    id: 'team-b',
    name: 'Équipe B',
    color: '#db2777',
    dailyMessageConfig: null,
  },
];

function message(
  id: string,
  text: string,
  overrides: Partial<EditableDailyMessage> = {},
): EditableDailyMessage {
  return {
    id,
    teamId: null,
    text,
    origin: null,
    culture: null,
    country: 'France',
    theme: 'Équipe',
    tone: 'Chaleureux',
    active: true,
    author: null,
    source: null,
    updatedAt: '2026-07-31T00:00:00.000Z',
    team: null,
    editable: true,
    ...overrides,
  };
}

const messages = [
  message('shared-active', 'Message commun actif'),
  message('shared-inactive', 'Message commun inactif', { active: false }),
  message('team-only', 'Message réservé à une équipe', {
    teamId: 'team-a',
    team: { name: 'Équipe A' },
  }),
];

describe('configuration des messages du jour', () => {
  beforeEach(() => {
    refresh.mockClear();
  });

  it('place la portée toutes les équipes en tête du parcours principal', () => {
    const html = renderToStaticMarkup(createElement(DailyMessageManager, {
      manageAll: true,
      featureEnabled: true,
      sharedConfig: null,
      teams,
      messages,
    }));

    expect(html).toContain('Toutes les équipes (2)');
    // Un seul point d'entrée pour le message global : le bandeau partagé.
    expect(html).toContain('Bandeau partagé — toutes les équipes');
    expect(html).toContain('Enregistrer pour toutes les équipes');
    expect(html.match(/Enregistrer pour toutes les équipes/g)).toHaveLength(1);
  });

  it('affiche l’éditeur de bandeau partagé dans la portée toutes les équipes', () => {
    const html = renderToStaticMarkup(createElement(DailyMessageManager, {
      manageAll: true,
      featureEnabled: true,
      teams,
      messages,
      sharedConfig: null,
    }));
    expect(html).toContain('Bandeau partagé — toutes les équipes');
    expect(html).toContain('Enregistrer pour toutes les équipes');
  });

  it('ne propose globalement que les messages communs actifs', () => {
    const html = renderToStaticMarkup(createElement(DailyMessageManager, {
      manageAll: true,
      featureEnabled: true,
      teams,
      messages,
      sharedConfig: null,
    }));
    // Le sélecteur « Message manuel » du bandeau partagé ne liste que les
    // messages communs actifs (teamId === null), jamais ceux d'une équipe.
    const options = html.match(
      /Message manuel<\/span><select[^>]*>([\s\S]*?)<\/select>/,
    )?.[1];

    expect(options).toContain('Message commun actif');
    expect(options).not.toContain('Message commun inactif');
    expect(options).not.toContain('Message réservé à une équipe');
  });

  it('aligne Afficher sous un libellé de même niveau que les autres champs', () => {
    const html = renderToStaticMarkup(createElement(DailyMessageManager, {
      manageAll: true,
      featureEnabled: true,
      teams: [teams[0]!],
      messages,
      sharedConfig: null,
    }));

    expect(html).toMatch(
      /<div class="space-y-1\.5"><span[^>]*>Affichage<\/span><label[^>]*>[\s\S]*type="checkbox"[\s\S]*Afficher<\/label><\/div>/,
    );
  });
});
