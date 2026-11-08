import { expect, it } from 'vitest';
import { latestDatedRevision } from '@/lib/dated-revision';

it('choisit la date puis la version sans muter la liste et respecte le plafond historique', () => {
  const rows = Object.freeze([
    { effectiveFrom: '2027-01-01', version: 7 }, { effectiveFrom: '2026-09-01', version: 5 },
    { effectiveFrom: '2026-09-01', version: 4 }, { effectiveFrom: '2026-01-01', version: 8 },
  ]);
  expect(latestDatedRevision(rows, '2026-09-01')).toBe(rows[1]);
  expect(latestDatedRevision(rows, '2026-09-01', 4)).toBe(rows[2]);
  expect(latestDatedRevision(rows, '2025-12-31')).toBeUndefined();
  expect(latestDatedRevision([], '2026-01-01')).toBeUndefined();
});
