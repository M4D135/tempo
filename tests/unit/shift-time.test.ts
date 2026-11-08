import { describe, expect, it } from 'vitest';
import { civilTimeToInstant, civilTimeTransitionsAffecting, resolveCivilTime } from '@/lib/shift-time';

describe('horaires de service : conversion civile stricte', () => {
  it('convertit un horaire de bureau avec le fuseau de l’équipe', () => {
    expect(civilTimeToInstant('2026-09-07', 9 * 60, 'Europe/Paris').toISOString()).toBe('2026-09-07T07:00:00.000Z');
    expect(civilTimeToInstant('2026-12-07', 9 * 60, 'Europe/Paris').toISOString()).toBe('2026-12-07T08:00:00.000Z');
  });
  it('convertit les fins de nuit dans le lendemain civil', () => {
    expect(civilTimeToInstant('2026-09-07', 1440 + 6 * 60, 'Europe/Paris').toISOString()).toBe('2026-09-08T04:00:00.000Z');
  });
  it('mesure les nuits de changement d’heure en heures réellement écoulées', () => {
    const springStart = civilTimeToInstant('2026-03-28', 22 * 60, 'Europe/Paris');
    const springEnd = civilTimeToInstant('2026-03-28', 1440 + 6 * 60, 'Europe/Paris');
    expect((springEnd.getTime() - springStart.getTime()) / 3_600_000).toBe(7);
    const autumnStart = civilTimeToInstant('2026-10-24', 22 * 60, 'Europe/Paris');
    const autumnEnd = civilTimeToInstant('2026-10-24', 1440 + 6 * 60, 'Europe/Paris');
    expect((autumnEnd.getTime() - autumnStart.getTime()) / 3_600_000).toBe(9);
  });
  it('refuse de décaler silencieusement une heure inexistante', () => {
    expect(() => civilTimeToInstant('2026-03-29', 150, 'Europe/Paris')).toThrow(expect.objectContaining({ code: 'nonexistent_shift_time' }));
  });
  it('refuse de choisir silencieusement entre deux heures identiques', () => {
    expect(() => civilTimeToInstant('2026-10-25', 150, 'Europe/Paris')).toThrow(expect.objectContaining({ code: 'ambiguous_shift_time' }));
  });
  it('respecte les fuseaux décalés de 45 minutes et les journées sautées', () => {
    expect(civilTimeToInstant('2026-09-07', 540, 'Asia/Kathmandu').toISOString()).toBe('2026-09-07T03:15:00.000Z');
    expect(() => civilTimeToInstant('2011-12-30', 540, 'Pacific/Apia')).toThrow(expect.objectContaining({ code: 'nonexistent_shift_time' }));
  });
  it('valide dates, minutes et fuseaux', () => {
    expect(() => civilTimeToInstant('2026-02-30', 540, 'UTC')).toThrow(expect.objectContaining({ code: 'invalid_shift_date' }));
    expect(() => civilTimeToInstant('2026-09-07', -1, 'UTC')).toThrow();
    expect(() => civilTimeToInstant('2026-09-07', 30.5, 'UTC')).toThrow();
    expect(() => civilTimeToInstant('2026-09-07', 2880, 'UTC')).toThrow();
    expect(() => civilTimeToInstant('2026-09-07', 540, 'Mars/Paris')).toThrow();
  });
  it('résout une heure doublée sur la première occurrence', () => {
    const resolved = resolveCivilTime('2026-10-25', 150, 'Europe/Paris');
    expect(resolved.instant.toISOString()).toBe('2026-10-25T00:30:00.000Z');
    expect(resolved.adjustment).toBe('first_occurrence');
  });
  it('résout une heure sautée sur l’instant de transition', () => {
    const resolved = resolveCivilTime('2027-03-28', 150, 'Europe/Paris');
    expect(resolved.instant.toISOString()).toBe('2027-03-28T01:00:00.000Z');
    expect(resolved.adjustment).toBe('after_gap');
  });
  it('ne signale aucun ajustement hors changement d’heure', () => {
    const resolved = resolveCivilTime('2026-10-25', 150, 'Asia/Tokyo');
    expect(resolved.adjustment).toBeNull();
    expect(resolved.instant.toISOString()).toBe(civilTimeToInstant('2026-10-25', 150, 'Asia/Tokyo').toISOString());
  });
  it('reste strict dans civilTimeToInstant', () => {
    expect(() => civilTimeToInstant('2026-10-25', 150, 'Europe/Paris')).toThrow(expect.objectContaining({ code: 'ambiguous_shift_time' }));
    expect(() => civilTimeToInstant('2027-03-28', 150, 'Europe/Paris')).toThrow(expect.objectContaining({ code: 'nonexistent_shift_time' }));
  });
  it('gère un saut de 30 minutes et un fuseau à 45 minutes', () => {
    const resolved = resolveCivilTime('2026-10-04', 135, 'Australia/Lord_Howe');
    expect(resolved.instant.toISOString()).toBe('2026-10-03T15:30:00.000Z');
    expect(resolved.adjustment).toBe('after_gap');
    expect(() => civilTimeToInstant('2026-10-04', 135, 'Australia/Lord_Howe')).toThrow(expect.objectContaining({ code: 'nonexistent_shift_time' }));
    const kathmandu = resolveCivilTime('2026-09-07', 540, 'Asia/Kathmandu');
    expect(kathmandu.adjustment).toBeNull();
    expect(kathmandu.instant.toISOString()).toBe(civilTimeToInstant('2026-09-07', 540, 'Asia/Kathmandu').toISOString());
  });
  it('renvoie des instants indépendants', () => {
    const first = resolveCivilTime('2026-09-07', 540, 'Europe/Paris');
    const second = resolveCivilTime('2026-09-07', 540, 'Europe/Paris');
    expect(first.instant).not.toBe(second.instant);
    first.instant.setFullYear(1999);
    expect(second.instant.toISOString()).toBe('2026-09-07T07:00:00.000Z');
  });
  it('liste les transitions qui touchent une heure civile', () => {
    const paris = civilTimeTransitionsAffecting(150, 'Europe/Paris', '2026-10-01', 24);
    expect(paris).toEqual(expect.arrayContaining([
      { date: '2026-10-25', kind: 'repeated', rangeStartMinute: 120, rangeEndMinute: 180 },
      { date: '2027-03-28', kind: 'skipped', rangeStartMinute: 120, rangeEndMinute: 180 },
    ]));
    expect(civilTimeTransitionsAffecting(180, 'Europe/Paris', '2026-10-01', 24)).toEqual([]);
    expect(civilTimeTransitionsAffecting(150, 'Asia/Tokyo', '2026-10-01', 24)).toEqual([]);
  });
});
