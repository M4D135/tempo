import { describe, expect, it } from 'vitest';
import { defaultSchedule } from '@/server/domain/duration';
import { leaveRangesOverlap, nearbyLeaveRanges, summarizeBackupAvailability, type AssistanceMember, type AssistanceRange } from '@/server/domain/leave-assistance';

const range: AssistanceRange = { startDate: '2026-09-07', endDate: '2026-09-07', startPart: 'FULL', endPart: 'FULL' };
function member(patch: Partial<AssistanceMember> = {}): AssistanceMember {
  return { primaryTeamId: 'team', memberships: [], schedule: defaultSchedule(), holidays: new Set(), requests: [], ...patch };
}

describe('aide au planning : calculs civils et confidentialité', () => {
  it('cherche au plus 28 périodes proches sans suggérer de date passée', () => {
    const rows = nearbyLeaveRanges(range, '2026-09-07');
    expect(rows).toHaveLength(14);
    expect(rows[0].startDate).toBe('2026-09-08');
    expect(rows.every((row) => row.startDate >= '2026-09-07' && row.startPart === 'FULL')).toBe(true);
    expect(nearbyLeaveRanges(range, '2026-01-01')).toHaveLength(28);
  });
  it('borne le travail et refuse les plages de demi-journées invalides', () => {
    expect(() => nearbyLeaveRanges({ ...range, endDate: '2027-09-07' }, '2026-09-07')).toThrow(/63 jours/);
    expect(() => nearbyLeaveRanges({ ...range, endPart: 'MORNING' }, '2026-09-07')).toThrow();
  });
  it('autorise deux demi-journées complémentaires, détecte une vraie superposition', () => {
    const morning: AssistanceRange = { ...range, startPart: 'MORNING', endPart: 'MORNING' };
    const afternoon: AssistanceRange = { ...range, startPart: 'AFTERNOON', endPart: 'AFTERNOON' };
    expect(leaveRangesOverlap(morning, afternoon)).toBe(false);
    expect(leaveRangesOverlap(range, afternoon)).toBe(true);
    expect(leaveRangesOverlap(range, { ...range, startDate: '2026-09-08', endDate: '2026-09-08' })).toBe(false);
  });
  it('vérifie le relais seulement pendant le temps travaillé du demandeur', () => {
    const schedule = defaultSchedule().map((day) => ({ ...day, afternoonWorking: false }));
    const backup = member({ requests: [{ ...range, startPart: 'AFTERNOON', endPart: 'AFTERNOON', status: 'APPROVED' }] });
    expect(summarizeBackupAvailability(range, member({ schedule }), backup)).toMatchObject({ total: 1, available: 1, unavailable: 0 });
  });
  it('distingue un relais absent et une disponibilité provisoire sans motif', () => {
    const backup = member({ requests: [
      { ...range, startPart: 'MORNING', endPart: 'MORNING', status: 'APPROVED' },
      { ...range, startPart: 'AFTERNOON', endPart: 'AFTERNOON', status: 'PENDING' },
    ] });
    const result = summarizeBackupAvailability(range, member(), backup);
    expect(result).toMatchObject({ total: 2, available: 0, unavailable: 1, tentative: 1 });
    expect(result.conflicts).toEqual([
      { date: '2026-09-07', half: 'MORNING', tentative: false },
      { date: '2026-09-07', half: 'AFTERNOON', tentative: true },
    ]);
  });
  it('respecte les fériés propres aux deux personnes', () => {
    expect(summarizeBackupAvailability(range, member({ holidays: new Set(['2026-09-07']) }), member()).total).toBe(0);
    expect(summarizeBackupAvailability(range, member(), member({ holidays: new Set(['2026-09-07']) })).unavailable).toBe(2);
  });
  it('ne compte pas un rattachement futur et respecte les bornes inclusives', () => {
    const backup = member({ primaryTeamId: 'other', memberships: [{ teamId: 'team', startDate: '2026-09-08', endDate: '2026-09-08' }] });
    expect(summarizeBackupAvailability(range, member(), backup).unavailable).toBe(2);
    const nextDay = { ...range, startDate: '2026-09-08', endDate: '2026-09-08' };
    expect(summarizeBackupAvailability(nextDay, member(), backup).available).toBe(2);
  });
  it('borne le détail des conflits sans tronquer le total', () => {
    const result = summarizeBackupAvailability({ ...range, endDate: '2026-09-11' }, member(), member({ primaryTeamId: 'other' }));
    expect(result.unavailable).toBe(10);
    expect(result.conflicts).toHaveLength(6);
  });
});
