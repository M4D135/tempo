import { describe, expect, it } from 'vitest';
import { canTransition, isActive, isEditable, nextStatus, TransitionError } from '@/server/domain/state';

describe('machine à états', () => {
  it('cycle nominal : brouillon → soumis → approuvé', () => {
    expect(nextStatus('DRAFT', 'submit')).toBe('PENDING');
    expect(nextStatus('PENDING', 'approve')).toBe('APPROVED');
  });

  it('rejet et demande de modification', () => {
    expect(nextStatus('PENDING', 'reject')).toBe('REJECTED');
    expect(nextStatus('PENDING', 'request_changes')).toBe('CHANGES_REQUESTED');
    expect(nextStatus('CHANGES_REQUESTED', 'reopen')).toBe('DRAFT');
    expect(nextStatus('CHANGES_REQUESTED', 'submit')).toBe('PENDING');
  });

  it('annulation d’une demande approuvée : cycle complet', () => {
    expect(nextStatus('APPROVED', 'request_cancellation')).toBe('CANCELLATION_PENDING');
    expect(nextStatus('CANCELLATION_PENDING', 'approve_cancellation')).toBe('CANCELLED');
    expect(nextStatus('CANCELLATION_PENDING', 'reject_cancellation')).toBe('APPROVED');
  });

  it('annulation directe avant décision', () => {
    expect(nextStatus('DRAFT', 'cancel')).toBe('CANCELLED');
    expect(nextStatus('PENDING', 'cancel')).toBe('CANCELLED');
  });

  it('transitions incohérentes rejetées', () => {
    expect(() => nextStatus('APPROVED', 'approve')).toThrow(TransitionError);
    expect(() => nextStatus('REJECTED', 'submit')).toThrow(TransitionError);
    expect(() => nextStatus('CANCELLED', 'cancel')).toThrow(TransitionError);
    expect(() => nextStatus('APPROVED', 'cancel')).toThrow(TransitionError); // doit passer par request_cancellation
    expect(() => nextStatus('DRAFT', 'approve')).toThrow(TransitionError);
    expect(canTransition('APPROVED', 'submit')).toBe(false);
  });

  it('prédicats', () => {
    expect(isActive('PENDING')).toBe(true);
    expect(isActive('APPROVED')).toBe(true);
    expect(isActive('CANCELLATION_PENDING')).toBe(true);
    expect(isActive('DRAFT')).toBe(false);
    expect(isActive('CANCELLED')).toBe(false);
    expect(isEditable('DRAFT')).toBe(true);
    expect(isEditable('CHANGES_REQUESTED')).toBe(true);
    expect(isEditable('PENDING')).toBe(false);
  });
});
