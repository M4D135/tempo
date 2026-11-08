import { describe, expect, it } from 'vitest';
import {
  bulkAllocationScopeKey,
  bulkAllocationSourceKey,
  bulkAllocationSourceKeyMatchesPrefix,
  bulkAllocationSourceKeyPrefix,
  canonicalBulkAllocationPayload,
  clampEffectiveDate,
  type BulkAllocationPayload,
} from '@/server/domain/bulk-allocation';

const BASE: BulkAllocationPayload = {
  organizationId: 'org-1',
  actorId: 'admin-1',
  leaveTypeId: 'type-1',
  year: 2026,
  quantity: 5,
  effectiveDate: '2026-03-10',
  reason: 'Allocation CP',
  beneficiaryIds: ['u1', 'u2'],
};

describe('bulkAllocationScopeKey', () => {
  it('qualifie le périmètre tous / équipe / sélection', () => {
    expect(bulkAllocationScopeKey({})).toBe('all');
    expect(bulkAllocationScopeKey({ teamId: 't1' })).toBe('team:t1');
  });
  it('déduplique et trie la sélection pour une clé stable', () => {
    expect(bulkAllocationScopeKey({ userIds: ['b', 'a', 'b'] })).toBe('users:a,b');
    expect(bulkAllocationScopeKey({ userIds: ['a', 'b'] })).toBe(bulkAllocationScopeKey({ userIds: ['b', 'a'] }));
  });
});

describe('canonicalBulkAllocationPayload', () => {
  it('est stable pour un même payload et change si un champ change', () => {
    expect(canonicalBulkAllocationPayload(BASE)).toBe(canonicalBulkAllocationPayload({ ...BASE }));
    expect(canonicalBulkAllocationPayload({ ...BASE, quantity: 5.5 }))
      .not.toBe(canonicalBulkAllocationPayload(BASE));
    expect(canonicalBulkAllocationPayload({ ...BASE, effectiveDate: '2026-03-11' }))
      .not.toBe(canonicalBulkAllocationPayload(BASE));
    expect(canonicalBulkAllocationPayload({ ...BASE, reason: 'Autre' }))
      .not.toBe(canonicalBulkAllocationPayload(BASE));
  });
  it('lie le hash à la décision d’éligibilité, pas seulement aux identifiants', () => {
    const eligible = { ...BASE, eligibility: [{ id: 'u1', willCredit: true }, { id: 'u2', willCredit: true }] };
    const partlySkipped = { ...BASE, eligibility: [{ id: 'u1', willCredit: true }, { id: 'u2', willCredit: false }] };
    expect(canonicalBulkAllocationPayload(eligible)).not.toBe(canonicalBulkAllocationPayload(partlySkipped));
    // L'ordre de saisie ne doit pas changer le hash.
    expect(canonicalBulkAllocationPayload({ ...BASE, eligibility: [...eligible.eligibility].reverse() }))
      .toBe(canonicalBulkAllocationPayload(eligible));
  });
});

describe('clés du grand livre', () => {
  const prefix = bulkAllocationSourceKeyPrefix({ organizationId: 'org-1', actorId: 'admin-1', clientRequestId: 'req-1' });
  it('préfixe la clé par soumission', () => {
    expect(prefix).toBe('admin-allocation:org-1:admin-1:req-1:');
  });
  it('lie la clé au hash du payload', () => {
    const key = bulkAllocationSourceKey(prefix, 'hash-abc', 'user-9');
    expect(key).toBe('admin-allocation:org-1:admin-1:req-1:hash-abc:user-9');
    expect(bulkAllocationSourceKeyMatchesPrefix(key, prefix, 'hash-abc')).toBe(true);
    expect(bulkAllocationSourceKeyMatchesPrefix(key, prefix, 'hash-autre')).toBe(false);
  });
});

describe('clampEffectiveDate', () => {
  const bounds = { periodStart: '2026-01-01', periodEnd: '2026-12-31' };
  it('borne « aujourd’hui » dans l’exercice quand aucune date n’est demandée', () => {
    expect(clampEffectiveDate('2026-06-15', undefined, bounds)).toEqual({ ok: true, effectiveDate: '2026-06-15' });
    expect(clampEffectiveDate('2025-12-31', undefined, bounds)).toEqual({ ok: true, effectiveDate: '2026-01-01' });
    expect(clampEffectiveDate('2027-01-05', undefined, bounds)).toEqual({ ok: true, effectiveDate: '2026-12-31' });
  });
  it('accepte une date demandée dans l’exercice', () => {
    expect(clampEffectiveDate('2026-06-15', '2026-02-03', bounds)).toEqual({ ok: true, effectiveDate: '2026-02-03' });
  });
  it('refuse une date hors de l’exercice choisi', () => {
    const res = clampEffectiveDate('2026-06-15', '2025-12-31', bounds);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('exercice choisi');
  });
  it('refuse une date future arbitraire (relève des programmes de recharge)', () => {
    const res = clampEffectiveDate('2026-06-15', '2026-08-01', bounds);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('programme de recharge');
  });
  it('accepte le début de l’exercice futur mais pas une autre date future (N+1)', () => {
    const next = { periodStart: '2027-01-01', periodEnd: '2027-12-31' };
    expect(clampEffectiveDate('2026-10-23', '2027-01-01', next)).toEqual({ ok: true, effectiveDate: '2027-01-01' });
    expect(clampEffectiveDate('2026-10-23', undefined, next)).toEqual({ ok: true, effectiveDate: '2027-01-01' });
    const arbitrary = clampEffectiveDate('2026-10-23', '2027-02-01', next);
    expect(arbitrary.ok).toBe(false);
    if (!arbitrary.ok) expect(arbitrary.error).toContain('programme de recharge');
  });
  it('suit une période juin-mai sans supposer janvier-décembre', () => {
    const juneToMay = { periodStart: '2026-06-01', periodEnd: '2027-05-31' };
    expect(clampEffectiveDate('2026-10-23', '2026-06-01', juneToMay)).toEqual({ ok: true, effectiveDate: '2026-06-01' });
    const next = { periodStart: '2027-06-01', periodEnd: '2028-05-31' };
    expect(clampEffectiveDate('2026-10-23', '2027-06-01', next)).toEqual({ ok: true, effectiveDate: '2027-06-01' });
    const arbitrary = clampEffectiveDate('2026-10-23', '2027-07-01', next);
    expect(arbitrary.ok).toBe(false);
    if (!arbitrary.ok) expect(arbitrary.error).toContain('programme de recharge');
  });
});
