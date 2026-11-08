import { describe, expect, it } from 'vitest';
import { blockCalendarDays, mergeConsecutiveRequests } from '@/server/domain/consecutive';

describe('fusion des demandes consécutives', () => {
  it('conserve une demande unique', () => {
    const blocks = mergeConsecutiveRequests([
      { id: 'a', startDate: '2026-08-17', endDate: '2026-08-17', chargedQuantity: 1 },
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      requestIds: ['a'],
      startDate: '2026-08-17',
      endDate: '2026-08-17',
      chargedQuantity: 1,
    });
  });

  it('fusionne des demandes qui se touchent', () => {
    const blocks = mergeConsecutiveRequests([
      { id: 'a', startDate: '2026-08-17', endDate: '2026-08-18', chargedQuantity: 2 },
      { id: 'b', startDate: '2026-08-19', endDate: '2026-08-21', chargedQuantity: 3 },
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].requestIds).toEqual(['a', 'b']);
    expect(blocks[0].endDate).toBe('2026-08-21');
    expect(blocks[0].chargedQuantity).toBe(5);
  });

  it('fusionne à travers un week-end (écart de 2 jours)', () => {
    // Vendredi 14/08 → lundi 17/08 : écart de 2 jours, même bloc.
    const blocks = mergeConsecutiveRequests([
      { id: 'a', startDate: '2026-08-10', endDate: '2026-08-14', chargedQuantity: 5 },
      { id: 'b', startDate: '2026-08-17', endDate: '2026-08-21', chargedQuantity: 5 },
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].chargedQuantity).toBe(10);
  });

  it('ne fusionse pas deux congés séparés par une semaine de travail', () => {
    // Semaine 10-14/08 puis semaine 24-28/08 : écart de 9 jours.
    const blocks = mergeConsecutiveRequests([
      { id: 'a', startDate: '2026-08-10', endDate: '2026-08-14', chargedQuantity: 5 },
      { id: 'b', startDate: '2026-08-24', endDate: '2026-08-28', chargedQuantity: 5 },
    ]);
    expect(blocks).toHaveLength(2);
  });

  it('fusionne les chevauchements', () => {
    const blocks = mergeConsecutiveRequests([
      { id: 'a', startDate: '2026-08-10', endDate: '2026-08-14', chargedQuantity: 5 },
      { id: 'b', startDate: '2026-08-12', endDate: '2026-08-14', chargedQuantity: 3 },
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].requestIds).toEqual(['a', 'b']);
  });

  it('trie par date de début avant de fusionner', () => {
    const blocks = mergeConsecutiveRequests([
      { id: 'b', startDate: '2026-08-19', endDate: '2026-08-21', chargedQuantity: 3 },
      { id: 'a', startDate: '2026-08-17', endDate: '2026-08-18', chargedQuantity: 2 },
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].requestIds).toEqual(['a', 'b']);
  });

  it('cumule les demi-journées dans la durée du bloc', () => {
    const blocks = mergeConsecutiveRequests([
      { id: 'a', startDate: '2026-08-17', endDate: '2026-08-17', chargedQuantity: 0.5 },
      { id: 'b', startDate: '2026-08-18', endDate: '2026-08-18', chargedQuantity: 0.5 },
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].chargedQuantity).toBe(1);
  });

  it('compte les jours calendaires du bloc', () => {
    const blocks = mergeConsecutiveRequests([
      { id: 'a', startDate: '2026-08-17', endDate: '2026-08-21', chargedQuantity: 5 },
    ]);
    expect(blockCalendarDays(blocks[0])).toBe(5);
  });
});
