import { describe, expect, it } from 'vitest';
import { decisionUrgency, filterDecisions, prioritizeDecisions, type DecisionTiming } from '@/server/domain/decision-inbox';

const today = '2026-09-07';
function decision(id: string, date: string, endDate = date, kind: DecisionTiming['kind'] = 'leave', requestedAt = '2026-09-01T10:00:00Z'): DecisionTiming {
  return { id, date, endDate: kind === 'balance' ? null : endDate, kind, requestedAt };
}

describe('priorité des décisions', () => {
  it.each(['leave', 'cancellation', 'shortening'] as const)('distingue une période %s terminée d’une période encore en cours', (kind) => {
    expect(decisionUrgency(decision('past', '2026-09-01', '2026-09-06', kind), today)).toEqual({ priority: 'regularize', label: 'Période terminée — à régulariser', urgent: true });
    expect(decisionUrgency(decision('ongoing', '2026-09-01', today, kind), today)).toEqual({ priority: 'current', label: 'En cours — à régulariser', urgent: true });
  });
  it('classe les effets de correction passés et du jour sans inventer une période de congé', () => {
    expect(decisionUrgency(decision('past', '2026-09-06', undefined, 'balance'), today)).toMatchObject({ priority: 'regularize', label: 'Effet passé — à régulariser' });
    expect(decisionUrgency(decision('now', today, undefined, 'balance'), today)).toMatchObject({ priority: 'current', label: 'Effet aujourd’hui' });
  });
  it('inclut le septième jour dans les urgences, mais pas le huitième', () => {
    expect(decisionUrgency(decision('seven', '2026-09-14'), today)).toEqual({ priority: 'soon', label: 'Dans 7 j', urgent: true });
    expect(decisionUrgency(decision('eight', '2026-09-15'), today)).toEqual({ priority: 'later', label: null, urgent: false });
  });
  it('priorise le planning immédiat, les régularisations puis les dates éloignées sans modifier la source', () => {
    const items = [decision('later', '2026-10-01'), decision('past', '2026-09-01'), decision('soon', '2026-09-08'), decision('current', today)];
    expect(prioritizeDecisions(items, today).map((item) => item.id)).toEqual(['current', 'soon', 'past', 'later']);
    expect(items.map((item) => item.id)).toEqual(['later', 'past', 'soon', 'current']);
  });
  it('départage une même date par ancienneté de la décision, puis par identifiant stable', () => {
    const items = [decision('z', today, today, 'leave', '2026-09-02'), decision('b', today), decision('a', today)];
    expect(prioritizeDecisions(items, today).map((item) => item.id)).toEqual(['a', 'b', 'z']);
  });
  it('combine type et urgence en conservant le tri', () => {
    const items = prioritizeDecisions([decision('late-balance', '2026-10-01', undefined, 'balance'), decision('balance', today, undefined, 'balance'), decision('leave', today)], today);
    expect(filterDecisions(items, 'balance', true).map((item) => item.id)).toEqual(['balance']);
    expect(filterDecisions(items, 'all', false)).toEqual(items);
    expect(filterDecisions(items, 'shortening', true)).toEqual([]);
  });
});
