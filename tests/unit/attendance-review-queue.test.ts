import { describe, expect, it } from 'vitest';
import { reviewAttendanceDay, paginateAttendanceReview, validateAttendanceReviewFilters, type AttendanceReviewRow } from '@/server/domain/attendance-review-queue';

const at = (time: string, date = '2030-01-07') => new Date(`${date}T${time}:00Z`).getTime();
const base = () => ({ userId: 'person', name: 'Léa Exemple', workDate: '2030-01-07', timeZone: 'Europe/Paris', now: at('10:00', '2030-01-08'),
  points: [{ kind: 'IN' as const, at: at('08:00') }, { kind: 'OUT' as const, at: at('15:00') }],
  expectedMinutes: 480, source: 'published_planning' as const, plannedEndAt: at('16:00'), publishedServiceActive: false,
  policy: { attendanceEnabled: true, webClockEnabled: true, workDayStartMinutes: 0, attendanceToleranceMinutes: 10 },
  pendingCorrections: 0, corrected: false, approvalCurrent: false, previousApproval: false });

describe('file de pointages : signaux à examiner', () => {
  it('compare les durées exactes à la tolérance configurée sans inventer de retard', () => {
    expect(reviewAttendanceDay(base())).toMatchObject({ type: 'DURATION_VARIANCE', deltaMinutes: -60, workedMilliseconds: 420 * 60_000 });
    const data = base(); data.policy.attendanceToleranceMinutes = 60;
    expect(reviewAttendanceDay(data)).toBeNull();
    data.points[1].at -= 1000;
    expect(reviewAttendanceDay(data)?.type).toBe('DURATION_VARIANCE');
  });
  it('distingue aucun pointage, repos, et aucune source publiée', () => {
    expect(reviewAttendanceDay({ ...base(), points: [] })).toMatchObject({ type: 'NO_PUNCH' });
    expect(reviewAttendanceDay({ ...base(), points: [], expectedMinutes: 0 })).toBeNull();
    expect(reviewAttendanceDay({ ...base(), points: [], expectedMinutes: null, source: 'none' })).toBeNull();
    expect(reviewAttendanceDay({ ...base(), expectedMinutes: null, source: 'none' })).toBeNull();
  });
  it('ne transforme pas une réalisation corrigée à zéro en présence inconnue', () => {
    expect(reviewAttendanceDay({ ...base(), points: [], corrected: true })).toMatchObject({ type: 'DURATION_VARIANCE', corrected: true, deltaMinutes: -480 });
    const data = base(); data.policy.attendanceToleranceMinutes = 500;
    expect(reviewAttendanceDay({ ...data, points: [], corrected: true })).toBeNull();
  });
  it('ne réclame pas de pointage lorsque le canal était désactivé', () => {
    const data = base(); data.policy.webClockEnabled = false;
    expect(reviewAttendanceDay({ ...data, points: [] })).toBeNull();
    // Les traces existantes restent examinables même après désactivation.
    expect(reviewAttendanceDay(data)?.type).toBe('DURATION_VARIANCE');
  });
  it('ne signale ni un service encore prévu ni une nuit active comme sortie oubliée', () => {
    const data = { ...base(), points: [{ kind: 'IN' as const, at: at('22:00') }], plannedEndAt: at('11:00', '2030-01-08'), publishedServiceActive: true };
    expect(reviewAttendanceDay(data)).toBeNull();
    expect(reviewAttendanceDay({ ...data, points: [] })).toBeNull();
    expect(reviewAttendanceDay({ ...base(), now: at('14:00'), points: [] })).toBeNull();
  });
  it('ne conclut pas à un écart pendant un service en plusieurs créneaux encore inachevé', () => {
    expect(reviewAttendanceDay({ ...base(), now: at('15:30') })).toBeNull();
  });
  it('retrouve un service ancien ouvert sans extrapoler sa durée jusqu’à maintenant', () => {
    const data = { ...base(), points: [{ kind: 'IN' as const, at: at('08:00') }, { kind: 'BREAK_START' as const, at: at('10:00') }] };
    expect(reviewAttendanceDay(data)).toMatchObject({ type: 'OPEN_SESSION', workedMilliseconds: 120 * 60_000, deltaMinutes: null });
  });
  it('respecte la frontière configurée pour un service sans planning publié', () => {
    const data = { ...base(), now: at('02:00', '2030-01-08'), points: [{ kind: 'IN' as const, at: at('22:00') }], expectedMinutes: null, source: 'none' as const, plannedEndAt: null };
    data.policy.workDayStartMinutes = 240;
    expect(reviewAttendanceDay(data)).toBeNull();
    expect(reviewAttendanceDay({ ...data, now: at('04:00', '2030-01-08') })?.type).toBe('OPEN_SESSION');
  });
  it('sépare événement incohérent et source illisible', () => {
    expect(reviewAttendanceDay({ ...base(), points: [{ kind: 'OUT', at: at('08:00') }] })?.type).toBe('INCOMPLETE');
    expect(reviewAttendanceDay({ ...base(), points: [{ kind: 'IN', at: NaN }] })?.type).toBe('SOURCE_ERROR');
  });
  it('retire la validation actuelle, mais conserve une correction en attente', () => {
    expect(reviewAttendanceDay({ ...base(), approvalCurrent: true })).toBeNull();
    expect(reviewAttendanceDay({ ...base(), approvalCurrent: true, pendingCorrections: 1 })?.type).toBe('PENDING_CORRECTION');
    expect(reviewAttendanceDay({ ...base(), sourceError: true, pendingCorrections: 1 })?.type).toBe('PENDING_CORRECTION');
  });
});

describe('filtres, dates et pagination de la file', () => {
  const filters = () => validateAttendanceReviewFilters({ from: '2030-01-01', to: '2030-01-08' }, '2030-01-08');
  it.each([
    { from: '2029-12-08' }, { from: '2030-02-30' }, { to: '2030-01-09' }, { from: ['2030-01-01'] },
    { page: '0' }, { page: '2.1' }, { page: '1001' }, { query: 'x'.repeat(101) }, { type: 'ABSENT' },
  ])('refuse une entrée hors contrat : %j', (value) => {
    expect(() => validateAttendanceReviewFilters({ from: '2030-01-01', to: '2030-01-08', ...value }, '2030-01-08')).toThrow();
  });
  it('filtre avant les comptes et la pagination, avec ordre stable et recherche accentuée', () => {
    const row = reviewAttendanceDay(base())!;
    const rows: AttendanceReviewRow[] = Array.from({ length: 45 }, (_, index) => ({ ...row, userId: `p${String(index).padStart(2, '0')}`, type: index % 2 ? 'NO_PUNCH' : 'DURATION_VARIANCE' }));
    rows.push({ ...row, userId: 'other', name: 'Hugo Exemple' });
    const page1 = paginateAttendanceReview(rows, { ...filters(), query: 'lea', type: 'DURATION_VARIANCE' });
    const page2 = paginateAttendanceReview(rows.reverse(), { ...filters(), query: 'lea', type: 'DURATION_VARIANCE', page: 2 });
    expect(page1).toMatchObject({ total: 23, searchedTotal: 45, page: 1, pages: 2, counts: { NO_PUNCH: 22, DURATION_VARIANCE: 23 } });
    expect(page1.rows).toHaveLength(20); expect(page2.rows).toHaveLength(3);
    expect(new Set([...page1.rows, ...page2.rows].map((r) => r.userId)).size).toBe(23);
  });
});

describe('sortie oubliée : journée de plus de 14 heures (constat P2)', () => {
  const forgotten = { ...base(), workDate: '2030-01-04', now: at('09:00', '2030-01-07'), expectedMinutes: null, source: 'none' as const, plannedEndAt: null,
    points: [{ kind: 'IN' as const, at: at('08:00', '2030-01-04') }, { kind: 'OUT' as const, at: at('08:00', '2030-01-07') }] };
  it('signale 72 h sans prévu au lieu de les ignorer', () => {
    expect(reviewAttendanceDay(forgotten)).toMatchObject({ type: 'LONG_SESSION', workedMilliseconds: 72 * 3_600_000, expectedMinutes: null });
  });
  it('signale aussi au-delà du seuil avec un prévu, mais pas à 14 h tout juste', () => {
    expect(reviewAttendanceDay({ ...base(), points: [{ kind: 'IN', at: at('06:00') }, { kind: 'OUT', at: at('20:01') }] })?.type).toBe('LONG_SESSION');
    expect(reviewAttendanceDay({ ...base(), expectedMinutes: 840, points: [{ kind: 'IN', at: at('06:00') }, { kind: 'OUT', at: at('20:00') }] })).toBeNull();
  });
});

describe('repères de durée du travail dans la file (constat R2, rapport H §8)', () => {
  const longDay = [{ code: 'LONG_DAY' as const, minutes: 601 }];
  it('ajoute les repères au motif existant sans le remplacer', () => {
    expect(reviewAttendanceDay({ ...base(), markers: longDay })).toMatchObject({ type: 'DURATION_VARIANCE', markers: longDay });
    expect(reviewAttendanceDay(base())).toMatchObject({ type: 'DURATION_VARIANCE', markers: [] });
  });
  it('fait entrer dans la file une journée sinon sans écart, avec un motif dédié', () => {
    const data = base(); data.policy.attendanceToleranceMinutes = 60;
    expect(reviewAttendanceDay(data)).toBeNull();
    expect(reviewAttendanceDay({ ...data, markers: [{ code: 'SHORT_REST', minutes: 600 }] }))
      .toMatchObject({ type: 'WORKING_TIME', markers: [{ code: 'SHORT_REST', minutes: 600 }], deltaMinutes: -60 });
  });
  it('ne bloque ni ne remplace une validation actuelle, et attend la fin du service', () => {
    expect(reviewAttendanceDay({ ...base(), approvalCurrent: true, markers: longDay })).toBeNull();
    expect(reviewAttendanceDay({ ...base(), now: at('15:30'), markers: longDay })).toBeNull();
    expect(reviewAttendanceDay({ ...base(), publishedServiceActive: true, markers: longDay })).toBeNull();
  });
  it('accepte le motif dédié dans les filtres et le classe après les motifs existants', () => {
    const filters = validateAttendanceReviewFilters({ from: '2030-01-01', to: '2030-01-08', type: 'WORKING_TIME' }, '2030-01-08');
    expect(filters.type).toBe('WORKING_TIME');
    const row = reviewAttendanceDay(base())!;
    const page = paginateAttendanceReview([{ ...row, userId: 'a', type: 'WORKING_TIME' }, { ...row, userId: 'b', type: 'SOURCE_ERROR' }], { ...filters, type: 'ALL' });
    expect(page.rows.map((item) => item.type)).toEqual(['SOURCE_ERROR', 'WORKING_TIME']);
    expect(page.counts.WORKING_TIME).toBe(1);
  });
});
