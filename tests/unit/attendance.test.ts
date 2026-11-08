import { describe, expect, it } from 'vitest';
import {
  allowedAttendanceKinds, analyzeAttendance, assertAttendanceTransition, attendanceVariance,
  attendanceWorkDate, validateAttendanceCorrection, type AttendanceKind,
} from '@/server/domain/attendance';

const point = (kind: AttendanceKind, instant: string) => ({ kind, at: Date.parse(instant) });
const day = [
  point('IN', '2030-01-07T08:00:00Z'), point('BREAK_START', '2030-01-07T12:00:00Z'),
  point('BREAK_END', '2030-01-07T12:45:00Z'), point('OUT', '2030-01-07T16:00:00Z'),
];

describe('pointage : états et durées réelles', () => {
  it('retire les pauses constatées et ne change pas les événements en entrée', () => {
    const before = JSON.stringify(day);
    expect(analyzeAttendance(day)).toMatchObject({ state: 'OUTSIDE', complete: true,
      workedMilliseconds: 435 * 60_000, breakMilliseconds: 45 * 60_000, anomalies: [] });
    expect(JSON.stringify(day)).toBe(before);
  });

  it('ferme une sortie effectuée pendant une pause sans compter celle-ci comme travail', () => {
    expect(analyzeAttendance([day[0], day[1], day[3]])).toMatchObject({
      workedMilliseconds: 240 * 60_000, breakMilliseconds: 240 * 60_000, complete: true,
    });
  });

  it('additionne des services successifs, sans chevauchement implicite', () => {
    const points = [...day, point('IN', '2030-01-07T18:00:00Z'), point('OUT', '2030-01-07T19:00:00Z')];
    expect(analyzeAttendance(points).workedMilliseconds).toBe(495 * 60_000);
  });

  it('garde une entrée ouverte et calcule séparément la durée provisoire', () => {
    expect(analyzeAttendance([day[0]])).toMatchObject({ state: 'WORKING', complete: false, workedMilliseconds: 0 });
    expect(analyzeAttendance([day[0]], { now: Date.parse('2030-01-07T10:00:00Z') })).toMatchObject({
      state: 'WORKING', workedMilliseconds: 120 * 60_000, anomalies: [], sessionStart: day[0].at,
    });
    expect(analyzeAttendance([day[0]], { closedDay: true }).anomalies).toEqual([{ code: 'missing_out', index: 0 }]);
  });

  it('signale les états incohérents sans inventer un intervalle de travail', () => {
    const result = analyzeAttendance([point('OUT', '2030-01-07T07:00:00Z'), day[0], point('IN', '2030-01-07T09:00:00Z'), day[3]]);
    expect(result.workedMilliseconds).toBe(480 * 60_000);
    expect(result.complete).toBe(false);
    expect(result.anomalies).toHaveLength(2);
    expect(result.anomalies.map((item) => item.code)).toEqual(['unexpected_event', 'unexpected_event']);
  });

  it('impose les boutons et transitions possibles', () => {
    expect(allowedAttendanceKinds('OUTSIDE')).toEqual(['IN']);
    expect(allowedAttendanceKinds('WORKING')).toEqual(['BREAK_START', 'OUT']);
    expect(allowedAttendanceKinds('BREAK')).toEqual(['BREAK_END', 'OUT']);
    expect(() => assertAttendanceTransition('OUTSIDE', 'OUT')).toThrow('état actuel');
    expect(() => assertAttendanceTransition('WORKING', 'IN')).toThrow('état actuel');
  });

  it('mesure une heure réelle au passage à l’heure d’été et trois à l’heure d’hiver', () => {
    expect(analyzeAttendance([point('IN', '2030-03-31T01:30:00+01:00'), point('OUT', '2030-03-31T03:30:00+02:00')]).workedMilliseconds).toBe(60 * 60_000);
    expect(analyzeAttendance([point('IN', '2030-10-27T01:30:00+02:00'), point('OUT', '2030-10-27T03:30:00+01:00')]).workedMilliseconds).toBe(180 * 60_000);
  });
});

describe('jour de travail et instants explicites', () => {
  it('rattache l’entrée à son jour civil et à la frontière configurée de l’équipe', () => {
    const at = Date.parse('2029-12-31T23:30:00Z');
    expect(attendanceWorkDate(at, 'Europe/Paris')).toBe('2030-01-01');
    expect(attendanceWorkDate(at, 'Europe/Paris', 240)).toBe('2029-12-31');
    expect(attendanceWorkDate(at, 'America/Los_Angeles')).toBe('2029-12-31');
    expect(attendanceWorkDate(Date.parse('2030-01-07T03:00:00Z'), 'Europe/Paris', 240)).toBe('2030-01-07');
  });

  it('ne soustrait pas une durée UTC à une frontière civile durant le changement d’heure', () => {
    expect(attendanceWorkDate(Date.parse('2030-03-31T01:30:00Z'), 'Europe/Paris', 240)).toBe('2030-03-30');
    expect(attendanceWorkDate(Date.parse('2030-03-31T02:00:00Z'), 'Europe/Paris', 240)).toBe('2030-03-31');
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER])('refuse un horodatage numérique inexploitable %s', (at) => {
    expect(() => analyzeAttendance([{ kind: 'IN', at }])).toThrow('invalide');
  });

  it('refuse les configurations de journée invalides', () => {
    expect(() => attendanceWorkDate(day[0].at, 'Not/AZone')).toThrow('configurés');
    expect(() => attendanceWorkDate(day[0].at, 'UTC', -1)).toThrow('configurés');
    expect(() => attendanceWorkDate(Number.NaN, 'UTC')).toThrow('invalide');
  });
});

describe('écarts prévu/réalisé, sans règle RH implicite', () => {
  const input = { expectedMinutes: 480, workedMilliseconds: 475 * 60_000, toleranceMinutes: 5, complete: true, pointCount: 2 };
  it('applique la tolérance configurée sans arrondir avant comparaison', () => {
    expect(attendanceVariance(input)).toMatchObject({ actualMinutes: 475, deltaMinutes: -5, status: 'MATCH' });
    expect(attendanceVariance({ ...input, workedMilliseconds: input.workedMilliseconds - 1 }).status).toBe('SHORT');
    expect(attendanceVariance({ ...input, workedMilliseconds: 486 * 60_000 }).status).toBe('EXCESS');
  });
  it('distingue absence de prévu, absence de pointage et journée encore incomplète', () => {
    expect(attendanceVariance({ ...input, expectedMinutes: null }).status).toBe('NO_PLAN');
    expect(attendanceVariance({ ...input, workedMilliseconds: 0, pointCount: 0 }).status).toBe('MISSING');
    expect(attendanceVariance({ ...input, workedMilliseconds: 0, expectedMinutes: 0, pointCount: 0 }).status).toBe('MATCH');
    expect(attendanceVariance({ ...input, complete: false }).status).toBe('INCOMPLETE');
  });
});

describe('corrections proposées', () => {
  it('accepte une journée cohérente et une absence de pointage justifiée', () => {
    expect(validateAttendanceCorrection({ points: day, reason: ' Pause oubliée ' })).toEqual({ points: day, reason: 'Pause oubliée' });
    expect(validateAttendanceCorrection({ points: [], reason: 'Aucun travail effectué ce jour' }).points).toEqual([]);
  });
  it('refuse une correction sans justification, incomplète ou contradictoire', () => {
    expect(() => validateAttendanceCorrection({ points: day, reason: ' ' })).toThrow('Expliquez');
    expect(() => validateAttendanceCorrection({ points: [day[0]], reason: 'Sortie oubliée' })).toThrow('cohérentes');
    expect(() => validateAttendanceCorrection({ points: [day[3], day[0]], reason: 'Horaire inversé' })).toThrow('se suivre');
    expect(() => validateAttendanceCorrection({ points: [day[0], day[0]], reason: 'Double pointage' })).toThrow('doublon');
  });
  it('borne les corrections et ne crée pas un service de plusieurs jours', () => {
    expect(() => validateAttendanceCorrection({ points: Array(65).fill(day[0]), reason: 'Trop de lignes' })).toThrow('64');
    expect(() => validateAttendanceCorrection({ points: [day[0], point('OUT', '2030-01-09T08:00:00Z')], reason: 'Service trop long' })).toThrow('36 heures');
  });
});
