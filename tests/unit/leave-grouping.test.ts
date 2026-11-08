import { describe, expect, it } from 'vitest';
import { extractYears } from '@/lib/leave-grouping';

describe('années des demandes', () => {
  it('inclut chaque année traversée par une demande', () => {
    expect(extractYears([
      { id: 'cross-year', startDate: '2026-12-28', endDate: '2027-01-05' },
      { id: 'historic', startDate: '2025-05-02', endDate: '2025-05-02' },
    ])).toEqual(['2027', '2026', '2025']);
  });
});
