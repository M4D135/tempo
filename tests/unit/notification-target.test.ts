import { describe, expect, it } from 'vitest';
import { safeNotificationTarget } from '@/server/domain/notifications';

describe('safeNotificationTarget', () => {
  it('conserve les chemins internes et leurs paramètres', () => {
    expect(safeNotificationTarget('/calendrier?vue=semaine#jour')).toBe('/calendrier?vue=semaine#jour');
  });

  it.each([
    null,
    undefined,
    '',
    'https://evil.example',
    '//evil.example',
    '/\\evil.example',
    '/calendrier\nhttps://evil.example',
    '/calendrier\u0000',
  ])('remplace une cible non sûre (%s)', (target) => {
    expect(safeNotificationTarget(target)).toBe('/notifications');
  });
});
