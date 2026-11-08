import { describe, expect, it } from 'vitest';
import { nextStatus, TransitionError } from '@/server/domain/state';

describe('Machine à états — offboard_cancel', () => {
  const origins = [
    'DRAFT',
    'PENDING',
    'CHANGES_REQUESTED',
    'APPROVED',
    'CANCELLATION_PENDING',
    'SHORTEN_PENDING',
  ] as const;

  it.each(origins)('%s → CANCELLED', (from) => {
    expect(nextStatus(from, 'offboard_cancel')).toBe('CANCELLED');
  });

  it('REJECTED est refusé', () => {
    expect(() => nextStatus('REJECTED', 'offboard_cancel')).toThrow(TransitionError);
  });

  it('CANCELLED est refusé', () => {
    expect(() => nextStatus('CANCELLED', 'offboard_cancel')).toThrow(TransitionError);
  });
});
