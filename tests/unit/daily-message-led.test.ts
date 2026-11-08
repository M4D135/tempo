import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  DailyMessageLed,
  ledInkFor,
} from '@/app/(app)/accueil/daily-message-led';
import type { DashboardDailyMessage } from '@/server/services/daily-messages';

const item: DashboardDailyMessage = {
  teamId: 'team-a',
  teamName: 'Équipe secrète',
  teamColor: '#18306f',
  teamAvatar: {
    kind: 'EMOJI',
    value: '🛰️',
    zoom: 1,
    offsetX: 0,
    offsetY: 0,
  },
  label: null,
  message: {
    id: 'message-a',
    text: 'Un message, rien de plus.',
  },
};

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((index) => {
    const value = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
    return value <= 0.04045
      ? value / 12.92
      : ((value + 0.055) / 1.055) ** 2.4;
  });
  return (0.2126 * channels[0]!)
    + (0.7152 * channels[1]!)
    + (0.0722 * channels[2]!);
}

describe('panneau LED du message du jour', () => {
  it('n’affiche que l’avatar et le texte quand le titre est vide', () => {
    const html = renderToStaticMarkup(
      createElement(DailyMessageLed, { items: [item], canManage: false }),
    );
    const visibleText = html.replace(/<[^>]+>/g, '');

    expect(visibleText).toContain('🛰️');
    expect(visibleText).toContain('Un message, rien de plus.');
    expect(visibleText).not.toContain('Équipe secrète');
    expect(html).not.toContain('<select');
    expect(html).not.toContain('daily-message-led__separator');
    expect(html).not.toContain('daily-message-led__title');
  });

  it('ajoute le titre et son séparateur uniquement lorsqu’ils existent', () => {
    const html = renderToStaticMarkup(
      createElement(DailyMessageLed, {
        items: [{ ...item, label: 'À retenir' }],
        canManage: true,
      }),
    );

    expect(html).toContain('daily-message-led__title');
    expect(html).toContain('daily-message-led__separator');
    expect(html).toContain('Régler le message de l’équipe Équipe secrète');
  });

  it('ne rend qu’un panneau et choisit d’abord l’équipe primaire', () => {
    const primary = {
      ...item,
      teamId: 'team-primary',
      teamName: 'Équipe primaire',
      message: {
        id: 'message-primary',
        text: 'Le message prioritaire.',
      },
    };
    const html = renderToStaticMarkup(
      createElement(DailyMessageLed, {
        items: [item, primary],
        canManage: false,
        initialTeamId: 'team-primary',
      }),
    );

    expect(html).toContain('<select');
    expect(html).toContain('Le message prioritaire.');
    expect(html).not.toContain('Un message, rien de plus.');
    expect(html.match(/class="daily-message-led"/g)).toHaveLength(1);
  });

  it('dérive de chaque teinte une lumière contrastée à au moins 7:1', () => {
    const backgroundLuminance = relativeLuminance('#05080b');
    for (const color of ['#000000', '#0000ff', '#ff0000', '#ffffff', 'invalide']) {
      const ink = ledInkFor(color);
      const ratio = (relativeLuminance(ink) + 0.05)
        / (backgroundLuminance + 0.05);
      expect(ink).toMatch(/^#[\da-f]{6}$/);
      expect(ratio).toBeGreaterThanOrEqual(7);
    }
  });
});
