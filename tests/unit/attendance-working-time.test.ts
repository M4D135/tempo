import { describe, expect, it } from 'vitest';
import { addDays } from '@/lib/dates';
import { analyzeAttendance, attendanceWorkDate, type AttendancePoint } from '@/server/domain/attendance';
import { attendanceWallInstant } from '@/server/domain/attendance-correction-preview';
import {
  attendanceGuideContext, attendanceWorkSegments, attendanceWorkingTimeGuides, ATTENDANCE_MARKER_CODES, ATTENDANCE_MARKER_LABELS, ATTENDANCE_WORKING_TIME_GUIDES,
} from '@/server/domain/attendance-working-time';

// 2030-01-07 est un lundi.
const at = (time: string, date = '2030-01-07') => Date.parse(`${date}T${time}Z`);
const day = (workDate: string, ...events: Array<[AttendancePoint['kind'], string, string?]>) =>
  ({ workDate, points: events.map(([kind, time, date]) => ({ kind, at: at(time, date ?? workDate) })) });
const codes = (result: ReturnType<typeof attendanceWorkingTimeGuides>, workDate: string) =>
  (result.get(workDate)?.markers ?? []).map((marker) => marker.code);
const one = (workDate: string, ...events: Array<[AttendancePoint['kind'], string, string?]>) =>
  codes(attendanceWorkingTimeGuides([day(workDate, ...events)]), workDate);

describe('repères de durée du travail : seuils publiés', () => {
  it('reprend les valeurs du Code du travail à défaut d’accord, sans autre réglage', () => {
    expect(ATTENDANCE_WORKING_TIME_GUIDES).toEqual({ maxDayMinutes: 600, breakDueMinutes: 360, minBreakMinutes: 20, minRestMinutes: 660, maxWeekMinutes: 2880 });
  });
});

describe('journée de plus de 10 heures', () => {
  it('ne signale pas exactement 10 h de travail effectif, pauses déduites', () => {
    expect(one('2030-01-07', ['IN', '07:00:00'], ['BREAK_START', '12:00:00'], ['BREAK_END', '13:00:00'], ['OUT', '18:00:00'])).toEqual([]);
  });
  it('signale dès la première seconde au-delà de 10 h et donne la durée exacte', () => {
    const result = attendanceWorkingTimeGuides([day('2030-01-07', ['IN', '07:00:00'], ['BREAK_START', '12:00:00'], ['BREAK_END', '13:00:00'], ['OUT', '18:00:01'])]);
    expect(result.get('2030-01-07')).toMatchObject({ workedMilliseconds: 600 * 60_000 + 1000, breakMilliseconds: 60 * 60_000 });
    expect(result.get('2030-01-07')!.markers).toEqual([{ code: 'LONG_DAY', minutes: expect.closeTo(600 + 1 / 60, 9) }]);
  });
  it('additionne les sessions d’une même journée de travail', () => {
    expect(one('2030-01-07', ['IN', '06:00:00'], ['OUT', '11:00:00'], ['IN', '12:00:00'], ['OUT', '17:00:01'])).toEqual(['LONG_DAY']);
  });
  it('ne compte que les segments terminés : une sortie oubliée n’est pas extrapolée', () => {
    expect(one('2030-01-07', ['IN', '06:00:00'], ['BREAK_START', '11:00:00'], ['BREAK_END', '11:30:00'])).toEqual([]);
  });
});

describe('six heures de travail sans pause de 20 minutes', () => {
  it('signale une séquence qui atteint exactement 6 h, pas une seconde de moins', () => {
    expect(one('2030-01-07', ['IN', '08:00:00'], ['OUT', '14:00:00'])).toEqual(['NO_BREAK']);
    expect(one('2030-01-07', ['IN', '08:00:00'], ['OUT', '13:59:59'])).toEqual([]);
  });
  it('ne reconnaît pas une pause de 19 min 59 s, mais reconnaît 20 minutes consécutives', () => {
    const short = attendanceWorkingTimeGuides([day('2030-01-07', ['IN', '08:00:00'], ['BREAK_START', '11:00:00'], ['BREAK_END', '11:19:59'], ['OUT', '14:19:59'])]);
    expect(short.get('2030-01-07')).toMatchObject({ longestStretchMilliseconds: 360 * 60_000, markers: [{ code: 'NO_BREAK', minutes: 360 }] });
    expect(one('2030-01-07', ['IN', '08:00:00'], ['BREAK_START', '11:00:00'], ['BREAK_END', '11:20:00'], ['OUT', '14:20:00'])).toEqual([]);
  });
  it('ne cumule pas plusieurs pauses courtes pour atteindre 20 minutes', () => {
    expect(one('2030-01-07', ['IN', '08:00:00'], ['BREAK_START', '10:00:00'], ['BREAK_END', '10:15:00'], ['BREAK_START', '12:00:00'], ['BREAK_END', '12:15:00'], ['OUT', '14:30:00'])).toEqual(['NO_BREAK']);
  });
  it('traite une sortie suivie d’une entrée comme une pause selon sa durée', () => {
    expect(one('2030-01-07', ['IN', '08:00:00'], ['OUT', '12:00:00'], ['IN', '12:30:00'], ['OUT', '16:30:00'])).toEqual([]);
    expect(one('2030-01-07', ['IN', '08:00:00'], ['OUT', '11:00:00'], ['IN', '11:10:00'], ['OUT', '14:10:00'])).toEqual(['NO_BREAK']);
  });
  it('signale une longue séquence après une pause prise trop tôt', () => {
    expect(one('2030-01-07', ['IN', '08:00:00'], ['BREAK_START', '09:00:00'], ['BREAK_END', '09:30:00'], ['OUT', '15:30:00'])).toEqual(['NO_BREAK']);
  });
});

describe('repos de moins de 11 heures entre deux journées', () => {
  it('mesure le repos à cheval sur minuit et le rattache à la journée qui reprend trop tôt', () => {
    const result = attendanceWorkingTimeGuides([
      day('2030-01-07', ['IN', '14:00:00'], ['BREAK_START', '18:00:00'], ['BREAK_END', '18:30:00'], ['OUT', '23:00:00']),
      day('2030-01-08', ['IN', '09:59:59'], ['OUT', '12:00:00']),
    ]);
    expect(codes(result, '2030-01-07')).toEqual([]);
    expect(result.get('2030-01-08')!.markers).toEqual([{ code: 'SHORT_REST', minutes: expect.closeTo(660 - 1 / 60, 9) }]);
    expect(codes(attendanceWorkingTimeGuides([
      day('2030-01-07', ['IN', '14:00:00'], ['BREAK_START', '18:00:00'], ['BREAK_END', '18:30:00'], ['OUT', '23:00:00']),
      day('2030-01-08', ['IN', '10:00:00'], ['OUT', '12:00:00']),
    ]), '2030-01-08')).toEqual([]);
  });
  it('part de la fin réelle d’un service de nuit rattaché à son jour de début', () => {
    const night = day('2030-01-07', ['IN', '22:00:00'], ['BREAK_START', '02:00:00', '2030-01-08'], ['BREAK_END', '02:30:00', '2030-01-08'], ['OUT', '06:00:00', '2030-01-08']);
    expect(codes(attendanceWorkingTimeGuides([night, day('2030-01-08', ['IN', '16:59:00'], ['OUT', '20:00:00'])]), '2030-01-08')).toEqual(['SHORT_REST']);
    expect(codes(attendanceWorkingTimeGuides([night, day('2030-01-08', ['IN', '17:00:00'], ['OUT', '20:00:00'])]), '2030-01-08')).toEqual([]);
  });
  it('compare à la dernière journée travaillée connue, même après un jour sans pointage', () => {
    const result = attendanceWorkingTimeGuides([
      day('2030-01-07', ['IN', '08:00:00'], ['OUT', '12:00:00']),
      day('2030-01-08'),
      day('2030-01-09', ['IN', '08:00:00'], ['OUT', '12:00:00']),
    ]);
    expect(codes(result, '2030-01-09')).toEqual([]);
    expect(result.get('2030-01-08')).toMatchObject({ workedMilliseconds: 0, markers: [] });
  });
  it('mesure le repos depuis la sortie, même quand une pause est restée ouverte jusqu’à elle (relecture)', () => {
    // Pause commencée à 21 h, sortie à 23 h, reprise à 8 h 30 : 9 h 30 hors présence, pas 11 h 30.
    const result = attendanceWorkingTimeGuides([
      day('2030-01-07', ['IN', '14:00:00'], ['BREAK_START', '21:00:00'], ['OUT', '23:00:00']),
      day('2030-01-08', ['IN', '08:30:00'], ['OUT', '12:00:00']),
    ]);
    expect(result.get('2030-01-08')!.markers).toEqual([{ code: 'SHORT_REST', minutes: 570 }]);
    expect(codes(attendanceWorkingTimeGuides([
      day('2030-01-07', ['IN', '14:00:00'], ['BREAK_START', '21:00:00'], ['OUT', '23:00:00']),
      day('2030-01-08', ['IN', '10:00:00'], ['OUT', '12:00:00']),
    ]), '2030-01-08')).toEqual([]);
  });
  it('ne conclut rien quand la journée précédente reste ouverte', () => {
    expect(codes(attendanceWorkingTimeGuides([
      day('2030-01-07', ['IN', '20:00:00'], ['BREAK_START', '23:00:00']),
      day('2030-01-08', ['IN', '06:00:00'], ['OUT', '10:00:00']),
    ]), '2030-01-08')).toEqual([]);
  });
});

describe('semaine de plus de 48 heures (lundi 0 h → dimanche 24 h)', () => {
  // Huit heures par jour, pause de 30 minutes comprise.
  const weekDays = (first: string, count: number) => Array.from({ length: count }, (_, index) =>
    day(addDays(first, index), ['IN', '08:00:00'], ['BREAK_START', '12:00:00'], ['BREAK_END', '12:30:00'], ['OUT', '16:30:00']));
  const weekCodes = (result: ReturnType<typeof attendanceWorkingTimeGuides>) => [...result].flatMap(([date, value]) =>
    value.markers.filter((marker) => marker.code === 'LONG_WEEK').map((marker) => ({ date, ...marker })));
  it('ne signale pas exactement 48 h', () => {
    expect(weekCodes(attendanceWorkingTimeGuides(weekDays('2030-01-07', 6)))).toEqual([]);
  });
  it('rattache le repère au jour où le total dépasse 48 h et donne le total connu de la semaine', () => {
    const days = weekDays('2030-01-07', 6);
    days.push(day('2030-01-13', ['IN', '09:00:00'], ['OUT', '09:00:01']));
    expect(weekCodes(attendanceWorkingTimeGuides(days))).toEqual([{ date: '2030-01-13', code: 'LONG_WEEK', minutes: expect.closeTo(2880 + 1 / 60, 9), weekStart: '2030-01-07' }]);
  });
  it('ne mélange pas deux semaines ISO', () => {
    // Du jeudi au mercredi suivant : 56 h sur sept jours, mais 32 h puis 24 h par semaine.
    expect(weekCodes(attendanceWorkingTimeGuides(weekDays('2030-01-10', 7)))).toEqual([]);
  });
  it('ignore l’ordre de transmission des journées', () => {
    const days = [...weekDays('2030-01-07', 6), day('2030-01-13', ['IN', '09:00:00'], ['OUT', '10:00:00'])].reverse();
    expect(weekCodes(attendanceWorkingTimeGuides(days)).map((marker) => marker.date)).toEqual(['2030-01-13']);
  });
});

describe('changement d’heure : durées mesurées entre instants réels', () => {
  const paris = (date: string, time: string) => attendanceWallInstant(date, time, 'Europe/Paris');
  it('compte 11 h réelles pour une nuit 22 h → 8 h lors du passage à l’heure d’hiver', () => {
    const start = paris('2026-10-24', '22:00');
    const workDate = attendanceWorkDate(start, 'Europe/Paris');
    expect(workDate).toBe('2026-10-24');
    const result = attendanceWorkingTimeGuides([{ workDate, points: [{ kind: 'IN', at: start }, { kind: 'BREAK_START', at: paris('2026-10-25', '01:00') }, { kind: 'BREAK_END', at: paris('2026-10-25', '01:30') }, { kind: 'OUT', at: paris('2026-10-25', '08:30') }] }]);
    expect(result.get(workDate)!.markers.map((marker) => marker.code)).toEqual(['LONG_DAY', 'NO_BREAK']);
    expect(result.get(workDate)!.workedMilliseconds).toBe(11 * 3_600_000);
  });
  it('n’invente pas un repos court quand l’heure reculée donne 11 h réelles', () => {
    const result = attendanceWorkingTimeGuides([
      { workDate: '2026-10-24', points: [{ kind: 'IN', at: paris('2026-10-24', '18:00') }, { kind: 'OUT', at: paris('2026-10-24', '23:00') }] },
      { workDate: '2026-10-25', points: [{ kind: 'IN', at: paris('2026-10-25', '09:00') }, { kind: 'OUT', at: paris('2026-10-25', '12:00') }] },
    ]);
    expect(result.get('2026-10-25')!.markers).toEqual([]);
  });
  it('signale un repos de 10 h réelles quand l’heure avance, même si l’horloge en affiche 11', () => {
    const result = attendanceWorkingTimeGuides([
      { workDate: '2027-03-27', points: [{ kind: 'IN', at: paris('2027-03-27', '18:00') }, { kind: 'OUT', at: paris('2027-03-27', '23:00') }] },
      { workDate: '2027-03-28', points: [{ kind: 'IN', at: paris('2027-03-28', '10:00') }, { kind: 'OUT', at: paris('2027-03-28', '12:00') }] },
    ]);
    expect(result.get('2027-03-28')!.markers).toEqual([{ code: 'SHORT_REST', minutes: 600 }]);
  });
});

describe('segments de travail et sources incohérentes', () => {
  it('reprend exactement le total du calcul journalier, événements inattendus ignorés', () => {
    const points: AttendancePoint[] = [{ kind: 'OUT', at: at('07:00:00') }, { kind: 'IN', at: at('08:00:00') }, { kind: 'IN', at: at('08:30:00') },
      { kind: 'BREAK_START', at: at('12:00:00') }, { kind: 'BREAK_END', at: at('12:45:00') }, { kind: 'OUT', at: at('16:00:00') }];
    const segments = attendanceWorkSegments(points);
    expect(segments).toEqual([{ start: at('08:00:00'), end: at('12:00:00') }, { start: at('12:45:00'), end: at('16:00:00') }]);
    expect(segments.reduce((sum, segment) => sum + segment.end - segment.start, 0)).toBe(analyzeAttendance(points, { closedDay: true }).workedMilliseconds);
  });
  it('refuse une journée en double ou une date invalide plutôt que de deviner', () => {
    expect(() => attendanceWorkingTimeGuides([day('2030-01-07'), day('2030-01-07')])).toThrow('une seule fois');
    expect(() => attendanceWorkingTimeGuides([day('2030-02-30')])).toThrow('date');
  });
});

describe('contexte de lecture nécessaire aux repères', () => {
  it('couvre les semaines ISO entières et la veille du premier jour', () => {
    // Mercredi 9 → vendredi 11 : du lundi 7 au dimanche 13.
    expect(attendanceGuideContext('2030-01-09', '2030-01-11')).toEqual({ from: '2030-01-07', to: '2030-01-13' });
    // Un lundi : la veille (dimanche) et l’avant-veille sont lues pour le repos.
    expect(attendanceGuideContext('2030-01-07', '2030-01-07')).toEqual({ from: '2030-01-05', to: '2030-01-13' });
  });
  it('nomme chaque repère sans parler de conformité ni de légalité', () => {
    expect(ATTENDANCE_MARKER_CODES).toEqual(['LONG_DAY', 'NO_BREAK', 'SHORT_REST', 'LONG_WEEK']);
    for (const code of ATTENDANCE_MARKER_CODES) expect(ATTENDANCE_MARKER_LABELS[code]).not.toMatch(/conform|légal|illégal|infraction/i);
  });
});
