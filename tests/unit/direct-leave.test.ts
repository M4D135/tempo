import { describe, expect, it } from 'vitest';
import { directLeaveReason } from '@/server/domain/direct-leave';

describe('Enregistrement direct de ses propres congés', () => {
  it('exempte les responsables selon leurs droits effectifs', () => {
    expect(directLeaveReason(false, new Set(['request.approve.team']))).toBe('responsibility');
    expect(directLeaveReason(false, new Set(['request.approve.any']))).toBe('responsibility');
  });
  it('conserve le mode confiance et respecte les refus ACL', () => {
    expect(directLeaveReason(false, new Set(['request.create.self']))).toBeNull();
    expect(directLeaveReason(true, new Set(['request.create.self']))).toBe('trust');
    expect(directLeaveReason(true, null)).toBeNull();
  });
});
