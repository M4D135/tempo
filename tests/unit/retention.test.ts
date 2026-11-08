import { describe, expect, it } from 'vitest';
import { computeCutoffs, isRequestPurgeable, validateRetentionConfig, DEFAULT_RETENTION } from '@/server/domain/retention';

describe('computeCutoffs', () => {
  const now = new Date('2026-08-16T12:00:00.000Z');

  it('cutoffs corrects avec les valeurs par defaut', () => {
    const cutoffs = computeCutoffs(DEFAULT_RETENTION, now);
    expect(cutoffs.notificationsBefore.toISOString()).toBe('2025-08-16T12:00:00.000Z');
    expect(cutoffs.auditBefore.toISOString()).toBe('2021-08-17T12:00:00.000Z');
    expect(cutoffs.archivedRequestsBefore.toISOString()).toBe('2024-08-16T12:00:00.000Z');
    expect(cutoffs.messagesBefore.toISOString()).toBe('2025-08-16T12:00:00.000Z');
  });

  it('cutoffs adaptes a une config custom', () => {
    const cutoffs = computeCutoffs({ notificationsDays: 30, auditDays: 90, archivedRequestsDays: 60, messagesDays: 15, accountRequestsDays: 45, operationsDays: 400 }, now);
    expect(cutoffs.notificationsBefore.toISOString()).toBe('2026-07-17T12:00:00.000Z');
    expect(cutoffs.auditBefore.toISOString()).toBe('2026-05-18T12:00:00.000Z');
    expect(cutoffs.archivedRequestsBefore.toISOString()).toBe('2026-06-17T12:00:00.000Z');
    expect(cutoffs.messagesBefore.toISOString()).toBe('2026-08-01T12:00:00.000Z');
    expect(cutoffs.accountRequestsBefore.toISOString()).toBe('2026-07-02T12:00:00.000Z');
    expect(cutoffs.operationsBefore.toISOString()).toBe('2025-07-12T12:00:00.000Z');
  });

  it('zero jours : cutoff = maintenant', () => {
    const cutoffs = computeCutoffs({ notificationsDays: 0, auditDays: 0, archivedRequestsDays: 0, messagesDays: 0, accountRequestsDays: 0, operationsDays: 0 }, now);
    expect(cutoffs.notificationsBefore.getTime()).toBe(now.getTime());
  });
});

describe('isRequestPurgeable', () => {
  const cutoff = new Date('2025-01-01T00:00:00.000Z');

  it('refusée, dernière modification avant le cutoff : purgeable', () => {
    expect(isRequestPurgeable({ status: 'REJECTED', updatedAt: new Date('2024-12-31') }, cutoff)).toBe(true);
  });

  it('APPROVED et PENDING : jamais purgeables, même très anciennes', () => {
    expect(isRequestPurgeable({ status: 'APPROVED', updatedAt: new Date('2020-01-01') }, cutoff)).toBe(false);
    expect(isRequestPurgeable({ status: 'PENDING', updatedAt: new Date('2020-01-01') }, cutoff)).toBe(false);
  });

  it('constat R4 : brouillon et demande retirée partent sur leur dernière modification', () => {
    expect(isRequestPurgeable({ status: 'DRAFT', updatedAt: new Date('2024-06-15') }, cutoff)).toBe(true);
    expect(isRequestPurgeable({ status: 'CANCELLED', updatedAt: new Date('2024-06-15') }, cutoff)).toBe(true);
    expect(isRequestPurgeable({ status: 'DRAFT', updatedAt: new Date('2025-06-01') }, cutoff)).toBe(false);
  });

  it('constat R4 : une annulation récente d’une absence approuvée il y a longtemps reste', () => {
    expect(isRequestPurgeable({ status: 'CANCELLED', updatedAt: new Date('2025-06-01') }, cutoff)).toBe(false);
  });
});

describe('validateRetentionConfig', () => {
  it('config valide : aucune erreur', () => {
    expect(validateRetentionConfig(DEFAULT_RETENTION)).toEqual([]);
  });

  it('valeur negative : erreur', () => {
    const errors = validateRetentionConfig({ ...DEFAULT_RETENTION, notificationsDays: -1 });
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain('Notifications : saisissez un nombre entier de jours entre 1 et');
  });

  it('valeur trop grande : erreur', () => {
    const errors = validateRetentionConfig({ ...DEFAULT_RETENTION, auditDays: 99999 });
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain('Journal d’audit');
  });

  it('valeur non-entiere : erreur', () => {
    const errors = validateRetentionConfig({ ...DEFAULT_RETENTION, messagesDays: 3.5 });
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain('Messages internes');
  });

  it('plusieurs erreurs : toutes rapportees', () => {
    const errors = validateRetentionConfig({ notificationsDays: -1, auditDays: -1, archivedRequestsDays: -1, messagesDays: -1, accountRequestsDays: -1, operationsDays: -1 });
    expect(errors.length).toBe(6);
  });

  it('constat R4 : pointages et planning gardés au moins un an (D3171-16)', () => {
    expect(validateRetentionConfig({ ...DEFAULT_RETENTION, operationsDays: 365 })).toEqual([]);
    const [error] = validateRetentionConfig({ ...DEFAULT_RETENTION, operationsDays: 364 });
    expect(error).toContain('D3171-16');
  });
});
