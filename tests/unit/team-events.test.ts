import { describe, expect, it } from 'vitest';
import {
  generateTeamEventOccurrences,
  normalizeTeamEventInput,
  normalizeTeamEventReminderOptionInput,
  normalizeTeamEventTypeInput,
  TeamEventValidationError,
  type TeamEventInput,
  type TeamEventRecurrenceSpec,
} from '@/server/domain/team-events';

const baseInput: TeamEventInput = {
  teamId: 'team-1',
  eventTypeId: 'type-1',
  reminderOptionId: 'reminder-2',
  title: 'Déjeuner d’équipe',
  description: null,
  startDate: '2026-01-31',
  endDate: '2026-01-31',
  startPart: 'FULL',
  endPart: 'FULL',
  recurrence: 'NONE',
  recurrenceInterval: 1,
  recurrenceUntil: null,
};

function spec(
  overrides: Partial<TeamEventRecurrenceSpec> = {},
): TeamEventRecurrenceSpec {
  return {
    startDate: '2026-01-31',
    endDate: '2026-01-31',
    startPart: 'FULL',
    endPart: 'FULL',
    recurrence: 'MONTHLY',
    recurrenceInterval: 1,
    recurrenceUntil: null,
    ...overrides,
  };
}

describe('validation des événements d’équipe', () => {
  it('normalise les textes et neutralise la récurrence résiduelle en mode unique', () => {
    expect(normalizeTeamEventInput({
      ...baseInput,
      teamId: ' team-1 ',
      title: '  Déjeuner d’équipe  ',
      description: '  Terrasse  ',
      recurrenceInterval: 12,
      recurrenceUntil: '2028-12-31',
    })).toMatchObject({
      teamId: 'team-1',
      title: 'Déjeuner d’équipe',
      description: 'Terrasse',
      recurrence: 'NONE',
      recurrenceInterval: 1,
      recurrenceUntil: null,
      eventTypeId: 'type-1',
      reminderOptionId: 'reminder-2',
    });
  });

  it('refuse les dates civiles, intervalles, rappels et demi-journées incohérents', () => {
    const invalidInputs: TeamEventInput[] = [
      { ...baseInput, startDate: '2026-02-30' },
      {
        ...baseInput,
        recurrence: 'WEEKLY',
        recurrenceInterval: 0,
      },
      { ...baseInput, eventTypeId: '' },
      {
        ...baseInput,
        startPart: 'MORNING',
        endPart: 'AFTERNOON',
      },
      {
        ...baseInput,
        recurrence: 'MONTHLY',
        recurrenceUntil: '2025-12-31',
      },
    ];

    for (const input of invalidInputs) {
      expect(() => normalizeTeamEventInput(input))
        .toThrow(TeamEventValidationError);
    }
  });

  it('refuse une durée démesurée ou une série dont les occurrences se chevauchent', () => {
    expect(() => normalizeTeamEventInput({
      ...baseInput,
      startDate: '2026-01-01',
      endDate: '2027-01-03',
    })).toThrowError(/366 jours/);

    expect(() => normalizeTeamEventInput({
      ...baseInput,
      startDate: '2026-01-01',
      endDate: '2026-01-08',
      startPart: 'FULL',
      endPart: 'FULL',
      recurrence: 'WEEKLY',
      recurrenceInterval: 1,
      recurrenceUntil: '2026-12-31',
    })).toThrowError(/plus courte que sa fréquence/);
  });

  it('valide les catalogues tenant sans figer leurs valeurs métier', () => {
    expect(normalizeTeamEventTypeInput({
      label: '  Moment collectif ',
      emoji: ' 🤝 ',
      color: '#5b5bd6',
      active: true,
      sortOrder: 25,
    })).toEqual({
      label: 'Moment collectif',
      emoji: '🤝',
      color: '#5B5BD6',
      active: true,
      sortOrder: 25,
    });

    expect(normalizeTeamEventReminderOptionInput({
      daysBefore: 45,
      label: '  Un mois et demi avant ',
      active: true,
      sortOrder: 60,
    })).toEqual({
      daysBefore: 45,
      label: 'Un mois et demi avant',
      active: true,
      sortOrder: 60,
    });
    expect(() => normalizeTeamEventReminderOptionInput({
      daysBefore: 367,
      label: 'Trop loin',
      active: true,
      sortOrder: 1,
    })).toThrow(TeamEventValidationError);
  });
});

describe('occurrences civiles récurrentes', () => {
  it('pince chaque occurrence mensuelle depuis l’ancre originale', () => {
    const occurrences = generateTeamEventOccurrences(
      spec(),
      { start: '2026-01-01', end: '2026-04-30' },
    );

    expect(occurrences.map((occurrence) => occurrence.startDate)).toEqual([
      '2026-01-31',
      '2026-02-28',
      '2026-03-31',
      '2026-04-30',
    ]);
  });

  it('pince le 29 février en année non bissextile puis retrouve l’ancre', () => {
    const occurrences = generateTeamEventOccurrences(
      spec({
        startDate: '2024-02-29',
        endDate: '2024-02-29',
        recurrence: 'YEARLY',
      }),
      { start: '2024-01-01', end: '2028-12-31' },
    );

    expect(occurrences.map((occurrence) => occurrence.startDate)).toEqual([
      '2024-02-29',
      '2025-02-28',
      '2026-02-28',
      '2027-02-28',
      '2028-02-29',
    ]);
  });

  it('respecte un intervalle hebdomadaire et la fin inclusive de série', () => {
    const occurrences = generateTeamEventOccurrences(
      spec({
        startDate: '2026-01-05',
        endDate: '2026-01-05',
        recurrence: 'WEEKLY',
        recurrenceInterval: 2,
        recurrenceUntil: '2026-02-02',
      }),
      { start: '2026-01-01', end: '2026-03-31' },
    );

    expect(occurrences.map((occurrence) => occurrence.startDate)).toEqual([
      '2026-01-05',
      '2026-01-19',
      '2026-02-02',
    ]);
  });

  it('retient une occurrence multi-jour qui chevauche la fenêtre', () => {
    const occurrences = generateTeamEventOccurrences(
      spec({
        startDate: '2026-01-30',
        endDate: '2026-02-02',
        startPart: 'AFTERNOON',
        endPart: 'MORNING',
      }),
      { start: '2026-02-01', end: '2026-02-01' },
    );

    expect(occurrences).toEqual([
      {
        occurrenceIndex: 0,
        startDate: '2026-01-30',
        endDate: '2026-02-02',
        startPart: 'AFTERNOON',
        endPart: 'MORNING',
      },
    ]);
  });

  it('saute directement près d’une fenêtre éloignée sans changer la série', () => {
    const occurrences = generateTeamEventOccurrences(
      spec({
        startDate: '2000-01-31',
        endDate: '2000-01-31',
      }),
      { start: '2026-02-01', end: '2026-04-30' },
    );

    expect(occurrences.map((occurrence) => occurrence.startDate)).toEqual([
      '2026-02-28',
      '2026-03-31',
      '2026-04-30',
    ]);
    expect(occurrences[0]?.occurrenceIndex).toBe(313);
  });
});
