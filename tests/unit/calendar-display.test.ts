import { describe, expect, it } from 'vitest';
import {
  CALENDAR_DISPLAYS,
  CALENDAR_PERIODS,
  calendarPeriodLabel,
  calendarPeriodNavLabels,
  calendarPeriodWindow,
  encodeCalendarChoice,
  parseCalendarChoice,
  resolveCalendarChoice,
  teamPlanningRange,
} from '@/server/domain/calendar-display';

describe('choix forme × période du calendrier', () => {
  it('lit les anciennes vues uniques comme un couple forme × période', () => {
    expect(parseCalendarChoice('planning')).toEqual({ display: 'planning', period: 'mois' });
    expect(parseCalendarChoice('equipe')).toEqual({ display: 'compact', period: 'semaine' });
    expect(parseCalendarChoice('semaine')).toEqual({ display: 'planning', period: 'semaine' });
    expect(parseCalendarChoice('mois')).toEqual({ display: 'calendrier', period: 'mois' });
    expect(parseCalendarChoice('agenda')).toEqual({ display: 'liste', period: 'mois' });
    expect(parseCalendarChoice('trimestre')).toEqual({ display: 'planning', period: 'trimestre' });
    expect(parseCalendarChoice('semestre')).toEqual({ display: 'planning', period: 'semestre' });
    expect(parseCalendarChoice('annee')).toEqual({ display: 'chaleur', period: 'annee' });
  });

  it('encode et relit toutes les combinaisons, et refuse le reste', () => {
    for (const display of CALENDAR_DISPLAYS) {
      for (const period of CALENDAR_PERIODS) {
        expect(parseCalendarChoice(encodeCalendarChoice({ display, period }))).toEqual({ display, period });
      }
    }
    for (const value of ['', 'inventee', 'planning-', '-mois', 'planning-mois-x', 'tableau-mois', 'planning-decennie', null, undefined]) {
      expect(parseCalendarChoice(value)).toBeNull();
    }
  });

  it('l’URL prime, une moitié manquante vient de la préférence la plus proche', () => {
    expect(resolveCalendarChoice({})).toEqual({ display: 'planning', period: 'mois' });
    expect(resolveCalendarChoice({ requestedDisplay: 'liste', requestedPeriod: 'semestre', accountPreference: 'chaleur-annee' }))
      .toEqual({ display: 'liste', period: 'semestre' });
    expect(resolveCalendarChoice({ requestedPeriod: 'trimestre', accountPreference: 'calendrier-mois' }))
      .toEqual({ display: 'calendrier', period: 'trimestre' });
    expect(resolveCalendarChoice({ requestedDisplay: 'compact', savedPreference: 'annee' }))
      .toEqual({ display: 'compact', period: 'annee' });
    // Un ancien lien `vue=` reste servi, et passe avant les préférences.
    expect(resolveCalendarChoice({ requestedView: 'equipe', accountPreference: 'liste-annee' }))
      .toEqual({ display: 'compact', period: 'semaine' });
    expect(resolveCalendarChoice({ requestedDisplay: 'inconnu', requestedPeriod: 'decennie', accountPreference: 'planning-semestre' }))
      .toEqual({ display: 'planning', period: 'semestre' });
  });
});

describe('fenêtres de période', () => {
  it('semaine : du lundi au dimanche autour de l’ancre, à cheval sur deux années', () => {
    const window = calendarPeriodWindow({ period: 'semaine', month: '2025-12', today: '2026-10-21', requestedAnchor: '2025-12-31' });
    expect([window.start, window.end, window.days.length]).toEqual(['2025-12-29', '2026-01-04', 7]);
    expect(window.months).toEqual(['2025-12', '2026-01']);
    expect(window.previous).toEqual({ month: '2025-12', anchor: '2025-12-25' });
    expect(window.next).toEqual({ month: '2026-01', anchor: '2026-01-08' });
    expect(window.current).toEqual({ month: '2026-10', anchor: '2026-10-21' });
    expect(calendarPeriodLabel(window)).toBe('29 décembre 2025 – 4 janvier 2026');
  });

  it('semaine sans ancre : celle d’aujourd’hui dans le mois courant, sinon celle du 1er', () => {
    expect(calendarPeriodWindow({ period: 'semaine', month: '2026-10', today: '2026-10-21' }).start).toBe('2026-10-19');
    expect(calendarPeriodWindow({ period: 'semaine', month: '2026-11', today: '2026-10-21' }).start).toBe('2026-10-26');
  });

  it('mois, trimestre, semestre et année civils', () => {
    const month = calendarPeriodWindow({ period: 'mois', month: '2028-02', today: '2026-10-21' });
    expect([month.start, month.end, month.days.length, month.previous.month, month.next.month]).toEqual(['2028-02-01', '2028-02-29', 29, '2028-01', '2028-03']);
    expect(calendarPeriodLabel(month)).toBe('février 2028');

    const quarter = calendarPeriodWindow({ period: 'trimestre', month: '2026-11', today: '2026-10-21' });
    expect([quarter.start, quarter.end, quarter.months, quarter.previous.month, quarter.next.month])
      .toEqual(['2026-10-01', '2026-12-31', ['2026-10', '2026-11', '2026-12'], '2026-07', '2027-01']);
    expect(calendarPeriodLabel(quarter)).toBe('4e trimestre 2026 (octobre – décembre)');

    const half = calendarPeriodWindow({ period: 'semestre', month: '2026-03', today: '2026-10-21' });
    expect([half.start, half.end, half.months.length]).toEqual(['2026-01-01', '2026-06-30', 6]);
    expect(calendarPeriodLabel(half)).toBe('1er semestre 2026 (janvier – juin)');

    const year = calendarPeriodWindow({ period: 'annee', month: '2028-07', today: '2026-10-21' });
    expect([year.start, year.end, year.days.length, year.months.length, year.previous.month, year.next.month, year.current.month])
      .toEqual(['2028-01-01', '2028-12-31', 366, 12, '2027-01', '2029-01', '2026-01']);
    expect(calendarPeriodLabel(year)).toBe('Année 2028');
  });

  it('le jour sélectionné n’est retenu que dans la fenêtre affichée', () => {
    expect(calendarPeriodWindow({ period: 'trimestre', month: '2026-11', today: '2026-10-21', requestedDay: '2026-12-24' }).selectedDay).toBe('2026-12-24');
    expect(calendarPeriodWindow({ period: 'trimestre', month: '2026-11', today: '2026-10-21', requestedDay: '2027-01-02' }).selectedDay).toBeNull();
    expect(calendarPeriodWindow({ period: 'mois', month: '2026-11', today: '2026-10-21', requestedDay: '2026-11-31' }).selectedDay).toBeNull();
  });

  it('refuse un mois invalide et nomme la navigation selon la période', () => {
    expect(() => calendarPeriodWindow({ period: 'mois', month: '2026-13', today: '2026-10-21' })).toThrow();
    expect(calendarPeriodNavLabels('annee')).toEqual({ previous: 'Année précédente', next: 'Année suivante' });
    expect(calendarPeriodNavLabels('trimestre').next).toBe('Trimestre suivant');
  });
});

describe('lien Horaires & postes', () => {
  it('borne une période longue à 62 jours autour d’aujourd’hui ou du jour choisi', () => {
    expect(teamPlanningRange({ start: '2026-10-01', end: '2026-10-31', today: '2026-10-21' }))
      .toEqual({ start: '2026-10-01', end: '2026-10-31' });
    expect(teamPlanningRange({ start: '2026-07-01', end: '2026-12-31', today: '2026-10-21' }))
      .toEqual({ start: '2026-10-21', end: '2026-12-21' });
    expect(teamPlanningRange({ start: '2026-07-01', end: '2026-12-31', today: '2026-10-21', selectedDay: '2026-12-28' }))
      .toEqual({ start: '2026-10-31', end: '2026-12-31' });
  });
});
