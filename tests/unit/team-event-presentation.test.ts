import { describe, expect, it } from 'vitest';
import { teamEventPartLabel } from '@/lib/team-event-presentation';

describe('présentation des événements d’équipe', () => {
  it('conserve le détail matin / après-midi', () => {
    expect(teamEventPartLabel({
      startDate: '2026-08-03',
      endDate: '2026-08-03',
      startPart: 'MORNING',
      endPart: 'MORNING',
    }, '2026-08-03')).toBe('Matin');
    expect(teamEventPartLabel({
      startDate: '2026-08-03',
      endDate: '2026-08-05',
      startPart: 'AFTERNOON',
      endPart: 'MORNING',
    }, '2026-08-05')).toBe('Jusqu’à midi');
  });
});
