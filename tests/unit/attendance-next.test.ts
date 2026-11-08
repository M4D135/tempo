import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { attendanceCorrectionMetrics, attendanceWallFields, attendanceWallInstant } from '@/server/domain/attendance-correction-preview';
import { attendancePeriod, attendancePeriodDay, addAttendancePeriodTotals, emptyAttendancePeriodTotals } from '@/server/domain/attendance-period';
import { attendanceReminderEligibility, attendanceReminderInQuietHours, type AttendanceReminderRule } from '@/server/domain/attendance-reminders';
import { attendanceCalculationPolicy } from '@/server/domain/attendance-policy-fingerprint';
import { calculateExpectedAttendance } from '@/server/services/attendance-expected';
import { validateAttendancePolicy } from '@/server/domain/attendance-policy';
import { CorrectionEditor } from '@/app/(app)/pointage/correction-editor';
const ms = (value: string) => new Date(value).getTime();
const points = [{ kind: 'IN' as const, at: ms('2030-01-07T22:00:00Z') }, { kind: 'BREAK_START' as const, at: ms('2030-01-08T02:00:00Z') }, { kind: 'BREAK_END' as const, at: ms('2030-01-08T02:30:00Z') }, { kind: 'OUT' as const, at: ms('2030-01-08T06:00:00Z') }];
const rule: AttendanceReminderRule = { effectiveFrom: '2029-01-01', createdAt: new Date('2029-01-01T00:00:00Z'), timeZone: 'UTC', reminderEnabled: true, reminderDelayMinutes: 30, reminderQuietStartMinutes: null, reminderQuietEndMinutes: null, reminderManagerEscalationMinutes: 120 };

describe('correction préremplie et comparaison', () => {
  it('compare travail, pauses et segment de nuit réel', () => {
    expect(attendanceCorrectionMetrics(points, 'UTC')).toEqual({ workedMilliseconds: 450 * 60000, breakMilliseconds: 30 * 60000, nightMilliseconds: 450 * 60000, complete: true });
    expect(attendanceCorrectionMetrics(points.slice(0, 1), 'UTC')).toMatchObject({ workedMilliseconds: 0, nightMilliseconds: 0, complete: false });
  });
  it('mesure la nuit du changement d’heure selon les instants', () => {
    expect(attendanceCorrectionMetrics([{ kind: 'IN', at: ms('2030-03-30T21:00:00Z') }, { kind: 'OUT', at: ms('2030-03-31T04:00:00Z') }], 'Europe/Paris').nightMilliseconds).toBe(7 * 3600000);
  });
  it('conserve les secondes et millisecondes des sources et refuse une nouvelle heure ambiguë', () => {
    const instant = ms('2030-01-07T08:12:34.567Z'); const wall = attendanceWallFields(instant, 'Europe/Paris');
    expect(attendanceWallInstant(wall.date, wall.time, 'Europe/Paris')).toBe(instant);
    expect(() => attendanceWallInstant('2030-10-27', '02:30', 'Europe/Paris')).toThrow('deux fois');
  });
  it('ne propose aucun réalisé fictif sans source et affiche le prévu séparément', () => {
    const html = renderToStaticMarkup(createElement(CorrectionEditor, { date: '2030-01-07', timeZone: 'UTC', plannedStartAt: '2030-01-07T08:00:00Z', plannedEndAt: '2030-01-07T16:00:00Z' }));
    expect(html).toContain('Aucun horaire réalisé connu'); expect(html).toContain('comme suggestion'); expect(html).not.toContain('value="08:00"'); expect(html).toContain('value="[]"');
  });
  it('reprend toutes les pauses effectives dans le formulaire', () => {
    const html = renderToStaticMarkup(createElement(CorrectionEditor, { date: '2030-01-07', timeZone: 'UTC', initialPoints: points }));
    expect(html).toContain('value="22:00:00.000"'); expect(html).toContain('value="02:30:00.000"'); expect(html).toContain('Comparaison de la correction');
  });
});
describe('bilan de période', () => {
  it('calcule la semaine civile et février bissextile', () => {
    expect(attendancePeriod('2030-01-09', 'week')).toMatchObject({ from: '2030-01-07', to: '2030-01-13' });
    expect(attendancePeriod('2032-02-04', 'month').dates).toHaveLength(29);
    expect(() => attendancePeriod('2030-02-30', 'week')).toThrow();
  });
  it('sépare inconnu, provisoire et validé sans additionner un faux zéro', () => {
    const absent = attendancePeriodDay({ points: [], expectedMinutes: 480, corrected: false, approved: false, pending: false, ended: true, now: ms('2030-01-08T12:00:00Z') });
    expect(absent).toMatchObject({ unknownDays: 1, comparableDays: 0, deltaMinutes: 0, workedMilliseconds: 0 });
    const open = attendancePeriodDay({ points: points.slice(0, 1), expectedMinutes: 480, corrected: false, approved: false, pending: false, ended: true, now: ms('2030-01-08T00:00:00Z') });
    expect(open).toMatchObject({ workedMilliseconds: 0, provisionalMilliseconds: 2 * 3600000, openDays: 1, comparableDays: 0 });
    const known = attendancePeriodDay({ points, expectedMinutes: 480, corrected: false, approved: true, pending: false, ended: true, now: ms('2030-01-08T12:00:00Z') });
    expect(known).toMatchObject({ deltaMinutes: -30, approvedMilliseconds: 450 * 60000 });
    const total = addAttendancePeriodTotals(addAttendancePeriodTotals(emptyAttendancePeriodTotals(), absent), known);
    expect(total).toMatchObject({ days: 2, expectedMinutes: 960, deltaMinutes: -30, unknownDays: 1 });
  });
  // Constat P7 : repos et jours non échus ne sont pas « inconnus » ;
  // missingDays suit NO_PUNCH (service terminé, aucun pointage ni correction).
  it('ne compte ni les repos ni les jours non échus parmi les inconnues', () => {
    const day = (expectedMinutes: number | null, ended: boolean) => attendancePeriodDay({ points: [], expectedMinutes, corrected: false, approved: false, pending: false, ended, now: 0 });
    expect(day(0, true)).toMatchObject({ unknownDays: 0, missingDays: 0, knownDays: 0 });
    expect(day(480, false)).toMatchObject({ unknownDays: 0, missingDays: 0 });
    expect(day(480, true)).toMatchObject({ unknownDays: 1, missingDays: 1 });
    expect(day(null, true)).toMatchObject({ unknownDays: 1, missingDays: 0, unpublishedDays: 1 });
  });
  it('un zéro corrigé est connu et comparable ; l’absence de planning reste explicite', () => {
    expect(attendancePeriodDay({ points: [], expectedMinutes: 480, corrected: true, approved: true, pending: false, ended: true, now: 0 })).toMatchObject({ unknownDays: 0, knownDays: 1, comparableDays: 1, deltaMinutes: -480 });
    expect(attendancePeriodDay({ points, expectedMinutes: null, corrected: false, approved: false, pending: false, ended: true, now: 0 })).toMatchObject({ unpublishedDays: 1, comparableDays: 0 });
  });
});
describe('prévu et pauses positionnées', () => {
  const window = { id: 'w', version: 1, startDate: '2030-01-07', endDate: '2030-01-07', configVersion: 1, settingsSnapshot: {}, publishedAt: new Date('2030-01-01') };
  const shift = { id: 's', version: 1, draft: window, date: '2030-01-07', slotCode: 'J', positionCode: 'P', startMinute: 480, endMinute: 960, endDayOffset: 0, breakMinutes: 60, timeZone: 'UTC', startsAt: new Date('2030-01-07T08:00:00Z'), endsAt: new Date('2030-01-07T16:00:00Z'), requiredSkillIds: [] };
  const request = { id: 'r', version: 1, status: 'APPROVED', startDate: '2030-01-07', endDate: '2030-01-07', startPart: 'AFTERNOON' as const, endPart: 'AFTERNOON' as const };
  const input = { organizationId: 'org', teamId: 'team', userId: 'staff', workDate: '2030-01-07', window, requests: [request] };
  it('ne change pas les empreintes et proratas des pauses historiques non positionnées', () => {
    const legacy = calculateExpectedAttendance({ ...input, shifts: [shift] });
    expect(calculateExpectedAttendance({ ...input, shifts: [{ ...shift, plannedBreaks: [] }] })).toEqual(legacy);
    expect(legacy.expectedMinutes).toBe(210);
  });
  it('déduit une absence seulement des segments prévus travaillés, en gardant la pause explicite dans l’empreinte', () => {
    const noon = calculateExpectedAttendance({ ...input, shifts: [{ ...shift, plannedBreaks: [{ startMinute: 720, dayOffset: 0, durationMinutes: 60 }] }] });
    const morning = calculateExpectedAttendance({ ...input, shifts: [{ ...shift, plannedBreaks: [{ startMinute: 600, dayOffset: 0, durationMinutes: 60 }] }] });
    expect(noon.expectedMinutes).toBe(240); expect(morning.expectedMinutes).toBe(180); expect(noon.sourceFingerprint).not.toBe(morning.sourceFingerprint);
  });
});
describe('rappel de repli sans service publié (constat P2)', () => {
  const entry = [{ kind: 'IN' as const, at: ms('2030-01-07T08:00:00Z') }];
  const input = { points: entry, rule, plannedEndAt: null, pendingCorrection: false };
  it('rappelle 10 heures après l’entrée, pas avant', () => {
    expect(attendanceReminderEligibility({ ...input, now: ms('2030-01-07T17:59:00Z') })).toBeNull();
    expect(attendanceReminderEligibility({ ...input, now: ms('2030-01-07T18:00:00Z') })).toMatchObject({ personal: true, fallback: true, manager: false });
  });
  it('remonte au responsable au même écart que pour un service publié', () => {
    expect(attendanceReminderEligibility({ ...input, now: ms('2030-01-07T19:30:00Z') })).toMatchObject({ manager: true });
  });
});
describe('rappels facultatifs de sortie', () => {
  const input = { points: points.slice(0, 1), rule, now: ms('2030-01-08T06:30:00Z'), plannedEndAt: ms('2030-01-08T06:00:00Z'), pendingCorrection: false };
  it('attend le délai puis n’escalade qu’au seuil choisi', () => {
    expect(attendanceReminderEligibility({ ...input, now: input.now - 1 })).toBeNull();
    expect(attendanceReminderEligibility(input)).toMatchObject({ personal: true, manager: false });
    expect(attendanceReminderEligibility({ ...input, now: ms('2030-01-08T08:00:00Z') })).toMatchObject({ manager: true });
  });
  it.each([{ plannedEndAt: null }, { points }, { pendingCorrection: true }, { rule: { ...rule, reminderEnabled: false } }, { rule: { ...rule, createdAt: new Date('2030-01-08T00:00:00Z') } }])('ne rappelle pas une session inéligible %j', (change) => {
    expect(attendanceReminderEligibility({ ...input, ...change })).toBeNull();
  });
  it('respecte une plage de silence nocturne et reprend à sa fin, sans changer la session', () => {
    const quiet = { ...rule, reminderQuietStartMinutes: 22 * 60, reminderQuietEndMinutes: 7 * 60 };
    expect(attendanceReminderInQuietHours(ms('2030-01-08T06:59:00Z'), quiet)).toBe(true);
    expect(attendanceReminderInQuietHours(ms('2030-01-08T07:00:00Z'), quiet)).toBe(false);
    expect(attendanceReminderEligibility({ ...input, rule: quiet })).toBeNull();
  });
  it('valide les seuils et n’active jamais les rappels par défaut', () => {
    const policy = { effectiveFrom: '2030-01-07', timeZone: 'UTC', attendanceEnabled: true, webClockEnabled: true, workDayStartMinutes: 0, attendanceToleranceMinutes: 0 };
    expect(validateAttendancePolicy(policy).reminderEnabled).toBe(false);
    expect(() => validateAttendancePolicy({ ...policy, reminderDelayMinutes: 30, reminderManagerEscalationMinutes: 20 })).toThrow('remontée');
    expect(() => validateAttendancePolicy({ ...policy, reminderQuietStartMinutes: 20 })).toThrow();
  });
  it('préserve exactement l’ancienne enveloppe de fingerprint lors de la migration', () => {
    const old = { id: 'policy', organizationId: 'org', version: 1, attendanceEnabled: true, createdAt: new Date('2020-01-01') };
    expect(JSON.stringify(attendanceCalculationPolicy({ ...old, reminderEnabled: false, reminderDelayMinutes: 30, reminderQuietStartMinutes: null, reminderQuietEndMinutes: null, reminderManagerEscalationMinutes: null }))).toBe(JSON.stringify(old));
  });
});
