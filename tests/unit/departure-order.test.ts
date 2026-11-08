import { describe, expect, it } from 'vitest';
import {
  DepartureOrderError,
  requestOverlapsPeriod,
  validateDepartureOrderDraft,
  validateEntryPositions,
  validateInformedOn,
} from '@/server/domain/departure-order';

function expectError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DepartureOrderError);
    expect((error as DepartureOrderError).code).toBe(code);
    return;
  }
  throw new Error(`Erreur ${code} attendue.`);
}

describe('domaine ordre des départs', () => {
  it('refuse une équipe vide', () => {
    expectError(() => validateDepartureOrderDraft({ teamId: '', periodStart: '2026-01-01', periodEnd: '2026-01-02', criteria: 'Test', clientRequestId: '11111111-1111-4111-8111-111111111111' }), 'invalid_team');
  });

  it('refuse une période invalide', () => {
    expectError(() => validateDepartureOrderDraft({ teamId: 'team', periodStart: 'bad', periodEnd: '2026-01-02', criteria: 'Test', clientRequestId: '11111111-1111-4111-8111-111111111111' }), 'invalid_period');
    expectError(() => validateDepartureOrderDraft({ teamId: 'team', periodStart: '2026-01-03', periodEnd: '2026-01-02', criteria: 'Test', clientRequestId: '11111111-1111-4111-8111-111111111111' }), 'invalid_period');
  });

  it('refuse une période trop longue', () => {
    expectError(() => validateDepartureOrderDraft({ teamId: 'team', periodStart: '2026-01-01', periodEnd: '2027-01-03', criteria: 'Test', clientRequestId: '11111111-1111-4111-8111-111111111111' }), 'period_too_long');
  });

  it('refuse des critères absents ou trop longs', () => {
    expectError(() => validateDepartureOrderDraft({ teamId: 'team', periodStart: '2026-01-01', periodEnd: '2026-01-02', criteria: ' ', clientRequestId: '11111111-1111-4111-8111-111111111111' }), 'criteria_required');
    expectError(() => validateDepartureOrderDraft({ teamId: 'team', periodStart: '2026-01-01', periodEnd: '2026-01-02', criteria: 'a'.repeat(2001), clientRequestId: '11111111-1111-4111-8111-111111111111' }), 'criteria_too_long');
  });

  it('refuse une référence trop longue', () => {
    expectError(() => validateDepartureOrderDraft({ teamId: 'team', periodStart: '2026-01-01', periodEnd: '2026-01-02', criteria: 'Test', consultationReference: 'a'.repeat(301), clientRequestId: '11111111-1111-4111-8111-111111111111' }), 'reference_too_long');
  });

  it('refuse un identifiant de soumission invalide', () => {
    expectError(() => validateDepartureOrderDraft({ teamId: 'team', periodStart: '2026-01-01', periodEnd: '2026-01-02', criteria: 'Test', clientRequestId: 'bad' }), 'invalid_request_id');
  });

  it('normalise une référence vide en null', () => {
    const result = validateDepartureOrderDraft({ teamId: 'team', periodStart: '2026-01-01', periodEnd: '2026-01-02', criteria: 'Test', consultationReference: '   ', clientRequestId: '11111111-1111-4111-8111-111111111111' });
    expect(result.consultationReference).toBeNull();
  });

  it('valide et renumérote les positions', () => {
    expect(validateEntryPositions([{ leaveRequestId: 'a', position: 5 }, { leaveRequestId: 'b', position: 2 }])).toEqual([
      { leaveRequestId: 'b', position: 1 },
      { leaveRequestId: 'a', position: 2 },
    ]);
  });

  it('refuse les entrées invalides, doublons et excès', () => {
    expectError(() => validateEntryPositions('bad'), 'invalid_entries');
    expectError(() => validateEntryPositions([{ leaveRequestId: 'a', position: 1 }, { leaveRequestId: 'a', position: 2 }]), 'duplicate_request');
    expectError(() => validateEntryPositions([{ leaveRequestId: 'a', position: 1 }, { leaveRequestId: 'b', position: 1 }]), 'duplicate_position');
    expectError(() => validateEntryPositions(Array.from({ length: 501 }, (_, index) => ({ leaveRequestId: `r${index}`, position: index + 1 }))), 'too_many_entries');
  });

  it('refuse une date d’information future', () => {
    expectError(() => validateInformedOn('2026-01-02', '2026-01-01'), 'invalid_informed_on');
  });

  it('détecte le chevauchement de périodes', () => {
    expect(requestOverlapsPeriod({ startDate: '2026-01-01', endDate: '2026-01-05' }, { start: '2026-01-05', end: '2026-01-10' })).toBe(true);
    expect(requestOverlapsPeriod({ startDate: '2026-01-01', endDate: '2026-01-04' }, { start: '2026-01-05', end: '2026-01-10' })).toBe(false);
  });
});
