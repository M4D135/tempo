import { describe, expect, it } from 'vitest';
import { canTransition, isActive, nextStatus } from '@/server/domain/state';
import {
  canShorten,
  isStrictlyEarlierEnd,
} from '@/server/services/shortening';

describe('spec 03 — raccourcissement (garde temporelle + transitions)', () => {
  describe('canShorten (garde temporelle)', () => {
    it("interdit le raccourcissement d'un congé déjà commencé", () => {
      expect(canShorten('2026-07-01', '2026-07-28')).toBe(false);
      expect(canShorten('2026-07-27', '2026-07-28')).toBe(false); // début hier → refusé
    });

    it('autorise le raccourcissement seulement si l’absence commence après aujourd’hui (spec 03 : startDate <= aujourd’hui refusé)', () => {
      expect(canShorten('2026-07-28', '2026-07-28')).toBe(false); // début aujourd’hui : déjà commencée
      expect(canShorten('2026-07-29', '2026-07-28')).toBe(true); // début demain
      expect(canShorten('2026-08-15', '2026-07-28')).toBe(true); // début futur
    });

    it('comparaison ISO lexicographique correcte (pas de bug de fin d’année)', () => {
      expect(canShorten('2026-12-31', '2026-01-01')).toBe(true); // futur lointain
      expect(canShorten('2025-12-31', '2026-01-01')).toBe(false); // passé
    });
  });

  describe('borne de fin d’un raccourcissement', () => {
    it('accepte une date antérieure et un passage journée entière vers matin', () => {
      expect(isStrictlyEarlierEnd(
        '2026-08-31',
        'FULL',
        '2026-08-05',
        'FULL',
      )).toBe(true);
      expect(isStrictlyEarlierEnd(
        '2026-08-05',
        'FULL',
        '2026-08-05',
        'MORNING',
      )).toBe(true);
    });

    it('refuse une extension et une borne inchangée', () => {
      expect(isStrictlyEarlierEnd(
        '2026-08-05',
        'FULL',
        '2026-08-31',
        'FULL',
      )).toBe(false);
      expect(isStrictlyEarlierEnd(
        '2026-08-05',
        'MORNING',
        '2026-08-05',
        'MORNING',
      )).toBe(false);
      expect(isStrictlyEarlierEnd(
        '2026-08-05',
        'MORNING',
        '2026-08-05',
        'FULL',
      )).toBe(false);
    });
  });

  describe('transitions request_shortening / approve_shortening / reject_shortening', () => {
    it('request_shortening : APPROVED → SHORTEN_PENDING', () => {
      expect(canTransition('APPROVED', 'request_shortening')).toBe(true);
      expect(nextStatus('APPROVED', 'request_shortening')).toBe('SHORTEN_PENDING');
    });

    it('request_shortening refusée depuis les autres états', () => {
      const others = ['DRAFT', 'PENDING', 'CHANGES_REQUESTED', 'REJECTED', 'CANCELLED', 'SHORTEN_PENDING'] as const;
      for (const s of others) {
        expect(canTransition(s, 'request_shortening')).toBe(false);
      }
    });

    it('approve_shortening : SHORTEN_PENDING → APPROVED', () => {
      expect(canTransition('SHORTEN_PENDING', 'approve_shortening')).toBe(true);
      expect(nextStatus('SHORTEN_PENDING', 'approve_shortening')).toBe('APPROVED');
    });

    it('reject_shortening : SHORTEN_PENDING → APPROVED', () => {
      expect(canTransition('SHORTEN_PENDING', 'reject_shortening')).toBe(true);
      expect(nextStatus('SHORTEN_PENDING', 'reject_shortening')).toBe('APPROVED');
    });

    it('SHORTEN_PENDING est un état actif (occupe calendrier + solde)', () => {
      expect(isActive('SHORTEN_PENDING')).toBe(true);
    });
  });
});
