import { describe, expect, it } from 'vitest';
import {
  creditPreconditions,
  validateLeaveEntitlementDecision,
  validateLeaveEntitlementDraft,
} from '@/server/domain/leave-entitlement';

const uuid = '11111111-1111-4111-8111-111111111111';

function draft(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'SICK_CARRYOVER',
    userId: 'user-1',
    leaveTypeId: 'type-1',
    sourcePeriodStart: '2028-01-01',
    quantity: 1.5,
    basis: 'Décompte RH',
    returnDate: null,
    informationDate: null,
    deadlineDate: null,
    clientRequestId: uuid,
    ...overrides,
  };
}

describe('validation des dossiers de droits', () => {
  it('accepte une demi-journée', () => {
    expect(validateLeaveEntitlementDraft(draft({ quantity: 2.5 })).quantity).toBe(2.5);
  });

  it.each([
    [{ kind: 'UNKNOWN' }, 'invalid_kind'],
    [{ userId: '' }, 'invalid_user'],
    [{ leaveTypeId: '' }, 'invalid_leave_type'],
    [{ sourcePeriodStart: 'bad' }, 'invalid_source_period'],
    [{ quantity: 0 }, 'invalid_quantity'],
    [{ quantity: 367 }, 'quantity_too_large'],
    [{ kind: 'SPLITTING', quantity: 30.5 }, 'splitting_quantity_too_large'],
    [{ quantity: 1.3 }, 'invalid_granularity'],
    [{ basis: '' }, 'basis_required'],
    [{ basis: 'x'.repeat(1001) }, 'basis_too_long'],
    [{ returnDate: 'bad' }, 'invalid_return_date'],
    [{ informationDate: 'bad' }, 'invalid_information_date'],
    [{ deadlineDate: 'bad' }, 'invalid_deadline_date'],
    [{ kind: 'SPLITTING', returnDate: '2028-01-02' }, 'splitting_dates_not_allowed'],
    [{ clientRequestId: 'bad' }, 'invalid_request_id'],
  ])('refuse %s', (overrides, code) => {
    expect(() => validateLeaveEntitlementDraft(draft(overrides))).toThrow(expect.objectContaining({ code }));
  });

  it.each([
    [{ decision: 'UNKNOWN' }, 'invalid_decision'],
    [{ rightsAlreadyCarried: 'maybe' }, 'invalid_rights_status'],
    [{ comment: 'x'.repeat(1001) }, 'comment_too_long'],
    [{ confirm: 'yes' }, 'invalid_confirmation'],
  ])('refuse la décision %s', (overrides, code) => {
    expect(() => validateLeaveEntitlementDecision({ decision: 'CREDIT', rightsAlreadyCarried: null, comment: '', confirm: true, ...overrides })).toThrow(expect.objectContaining({ code }));
  });

  it('applique les préconditions du report maladie', () => {
    expect(creditPreconditions({ kind: 'SICK_CARRYOVER', sourceClosed: false, rightsAlreadyCarried: false, expiredOnSource: 5, alreadyCreditedForSource: 0, quantity: 2 })).toMatchObject({ ok: false, code: 'source_not_closed' });
    expect(creditPreconditions({ kind: 'SICK_CARRYOVER', sourceClosed: true, rightsAlreadyCarried: true, expiredOnSource: 5, alreadyCreditedForSource: 0, quantity: 2 })).toMatchObject({ ok: false, code: 'rights_already_carried' });
    expect(creditPreconditions({ kind: 'SICK_CARRYOVER', sourceClosed: true, rightsAlreadyCarried: null, expiredOnSource: 5, alreadyCreditedForSource: 0, quantity: 2 })).toMatchObject({ ok: false, code: 'carry_status_required' });
    expect(creditPreconditions({ kind: 'SICK_CARRYOVER', sourceClosed: true, rightsAlreadyCarried: false, expiredOnSource: 5, alreadyCreditedForSource: 3, quantity: 2.5 })).toMatchObject({ ok: false, code: 'exceeds_expired' });
    expect(creditPreconditions({ kind: 'SICK_CARRYOVER', sourceClosed: true, rightsAlreadyCarried: false, expiredOnSource: 5, alreadyCreditedForSource: 3, quantity: 2 })).toMatchObject({ ok: true });
  });

  it('applique la précondition du fractionnement', () => {
    expect(creditPreconditions({ kind: 'SPLITTING', sourceClosed: false, rightsAlreadyCarried: null, expiredOnSource: 0, alreadyCreditedForSource: 1, quantity: 2 })).toMatchObject({ ok: false, code: 'splitting_already_credited' });
    expect(creditPreconditions({ kind: 'SPLITTING', sourceClosed: false, rightsAlreadyCarried: null, expiredOnSource: 0, alreadyCreditedForSource: 0, quantity: 2 })).toMatchObject({ ok: true });
  });
});
