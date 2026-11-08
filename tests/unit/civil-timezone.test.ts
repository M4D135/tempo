import { describe, expect, it } from 'vitest';
import {
  addDays,
  civilDateFromStoredBoundary,
  civilDateStartInTimeZone,
  todayISO,
} from '@/lib/dates';

describe('bornes des dates civiles par fuseau', () => {
  it.each([
    ['Europe/Paris', '2026-08-24', '2026-08-23T22:00:00.000Z'],
    ['Europe/Paris', '2026-12-24', '2026-12-23T23:00:00.000Z'],
    ['Indian/Reunion', '2026-08-24', '2026-08-23T20:00:00.000Z'],
    ['America/Martinique', '2026-08-24', '2026-08-24T04:00:00.000Z'],
  ])('%s convertit correctement %s', (timezone, civilDate, expected) => {
    expect(civilDateStartInTimeZone(civilDate, timezone).toISOString()).toBe(expected);
    expect(todayISO(timezone, civilDateStartInTimeZone(civilDate, timezone))).toBe(civilDate);
  });

  it('borne la fin au début du lendemain moins une milliseconde', () => {
    const end = new Date(
      civilDateStartInTimeZone(addDays('2026-10-25', 1), 'Europe/Paris').getTime() - 1,
    );
    expect(todayISO('Europe/Paris', end)).toBe('2026-10-25');
    expect(todayISO('Europe/Paris', new Date(end.getTime() + 1))).toBe('2026-10-26');
  });

  it('préserve les anciennes bornes UTC sans décaler leur date civile', () => {
    expect(civilDateFromStoredBoundary(
      new Date('2026-08-24T00:00:00.000Z'),
      'America/Martinique',
      'start',
    )).toBe('2026-08-24');
    expect(civilDateFromStoredBoundary(
      new Date('2026-08-24T23:59:59.999Z'),
      'Asia/Tokyo',
      'end',
    )).toBe('2026-08-24');
  });

  it('relit les nouvelles bornes dans le fuseau de la personne', () => {
    const start = civilDateStartInTimeZone('2026-08-24', 'America/Martinique');
    const end = new Date(
      civilDateStartInTimeZone('2026-08-25', 'America/Martinique').getTime() - 1,
    );
    expect(civilDateFromStoredBoundary(start, 'America/Martinique', 'start')).toBe('2026-08-24');
    expect(civilDateFromStoredBoundary(end, 'America/Martinique', 'end')).toBe('2026-08-24');
  });
});
