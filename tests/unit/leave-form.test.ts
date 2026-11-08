import { describe, expect, it } from 'vitest';
import { leaveRangeFromSelection, normalizeLeaveParts } from '@/lib/leave-form';

describe('normalisation des demi-journées du formulaire', () => {
  it('conserve une demi-journée cohérente sur une journée unique', () => {
    expect(normalizeLeaveParts(
      '2026-08-03',
      '2026-08-03',
      'MORNING',
      'AFTERNOON',
      'MORNING',
    )).toEqual({ startPart: 'MORNING', endPart: 'MORNING' });
  });

  it('normalise les bornes impossibles quand la demande devient multi-jours', () => {
    expect(normalizeLeaveParts(
      '2026-08-03',
      '2026-08-05',
      'MORNING',
      'AFTERNOON',
    )).toEqual({ startPart: 'FULL', endPart: 'FULL' });
  });

  it('préserve les bornes multi-jours valides', () => {
    expect(normalizeLeaveParts(
      '2026-08-03',
      '2026-08-05',
      'AFTERNOON',
      'MORNING',
    )).toEqual({ startPart: 'AFTERNOON', endPart: 'MORNING' });
  });
});

describe('sélection de cases du calendrier', () => {
  it('transforme les deux moitiés du même jour en journée complète', () => {
    expect(leaveRangeFromSelection(
      { date: '2026-08-03', half: 'MORNING' },
      { date: '2026-08-03', half: 'AFTERNOON' },
    )).toEqual({
      startDate: '2026-08-03',
      endDate: '2026-08-03',
      startPart: 'FULL',
      endPart: 'FULL',
    });
  });

  it('conserve une seule demi-journée', () => {
    expect(leaveRangeFromSelection(
      { date: '2026-08-03', half: 'AFTERNOON' },
      { date: '2026-08-03', half: 'AFTERNOON' },
    )).toEqual({
      startDate: '2026-08-03',
      endDate: '2026-08-03',
      startPart: 'AFTERNOON',
      endPart: 'AFTERNOON',
    });
  });

  it('ordonne une sélection inversée et garde ses demi-journées de bord', () => {
    expect(leaveRangeFromSelection(
      { date: '2026-08-07', half: 'MORNING' },
      { date: '2026-08-03', half: 'AFTERNOON' },
    )).toEqual({
      startDate: '2026-08-03',
      endDate: '2026-08-07',
      startPart: 'AFTERNOON',
      endPart: 'MORNING',
    });
  });

  it('étend matin à après-midi sur plusieurs jours en journées complètes', () => {
    expect(leaveRangeFromSelection(
      { date: '2026-08-03', half: 'MORNING' },
      { date: '2026-08-07', half: 'AFTERNOON' },
    )).toEqual({
      startDate: '2026-08-03',
      endDate: '2026-08-07',
      startPart: 'FULL',
      endPart: 'FULL',
    });
  });
});
