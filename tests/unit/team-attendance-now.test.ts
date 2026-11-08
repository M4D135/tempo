import { describe, expect, it } from 'vitest';
import { buildTeamAttendanceNow, type TeamNowPunch, type TeamNowCorrection } from '@/server/domain/team-attendance-now';
import { resolveAttendancePoints } from '@/server/domain/attendance-sources';

const at = (value: string) => Date.parse(value);
const now = at('2030-01-07T10:00:00Z');
const person = { id: 'p', name: 'Personne synthétique', primaryTeamId: 'team', memberships: [] };
const policy = { version: 1, effectiveFrom: '2029-01-01', timeZone: 'Europe/Paris', attendanceEnabled: true, webClockEnabled: true, workDayStartMinutes: 0 };
const shift = { userId: 'p', date: '2030-01-07', startsAt: at('2030-01-07T08:00:00Z'), endsAt: at('2030-01-07T16:00:00Z'), timeZone: 'Europe/Paris' };
const point = (kind: TeamNowPunch['kind'], instant: string, id: string = kind): TeamNowPunch => ({ id, userId: 'p', teamId: 'team', workDate: instant.slice(0, 10), timeZone: 'Europe/Paris', kind, at: at(instant), recordedAt: at(instant) });
const base = { teamId: 'team', now, clockEnabled: true, fallbackTimeZone: 'Europe/Paris', people: [person], policies: [policy], punches: [], corrections: [], shifts: [shift], publishedDates: new Set(['2030-01-07']), requests: new Map(), managedTeamNames: new Map([['team', 'Équipe']]) };

function row(input: Partial<Parameters<typeof buildTeamAttendanceNow>[0]> = {}) { return buildTeamAttendanceNow({ ...base, ...input }).rows[0]; }

describe('suivi d’équipe : états sourcés sans absence ni retard inventés', () => {
  it('sans pointage, reste attendu pendant et après le service publié', () => {
    expect(row()).toMatchObject({ state: 'EXPECTED', source: 'published_planning', lastEvent: null });
    expect(row().note).toContain('Présence à confirmer');
    expect(row({ now: at('2030-01-07T18:00:00Z') })).toMatchObject({ state: 'EXPECTED' });
    expect(row({ now: at('2030-01-07T06:00:00Z') }).note).toContain('à venir');
  });
  it('distingue service, pause et sortie depuis les traces réelles', () => {
    const entry = point('IN', '2030-01-07T08:00:00Z');
    expect(row({ punches: [entry] })).toMatchObject({ state: 'WORKING', source: 'punches', workedMilliseconds: 120 * 60000 });
    expect(row({ punches: [entry, point('BREAK_START', '2030-01-07T09:00:00Z')] })).toMatchObject({ state: 'BREAK', workedMilliseconds: 60 * 60000 });
    expect(row({ punches: [entry, point('OUT', '2030-01-07T09:00:00Z')] })).toMatchObject({ state: 'OUT' });
  });
  it('absence de planning, repos publié et module désactivé sont trois informations distinctes', () => {
    expect(row({ shifts: [], publishedDates: new Set() })).toMatchObject({ state: 'UNPUBLISHED', source: 'none' });
    expect(row({ shifts: [] })).toMatchObject({ state: 'REST', source: 'published_planning' });
    expect(row({ policies: [] })).toMatchObject({ state: 'DISABLED', source: 'configuration' });
    expect(row({ policies: [{ ...policy, webClockEnabled: false }] })).toMatchObject({ state: 'DISABLED' });
    expect(row({ policies: [{ ...policy, webClockEnabled: false }], punches: [point('IN', '2030-01-07T08:00:00Z')] })).toMatchObject({ state: 'WORKING' });
  });
  it('module arrêté : ne déduit plus une entrée manquante mais conserve les sources réelles', () => {
    expect(row({ clockEnabled: false })).toMatchObject({ state: 'DISABLED', source: 'configuration', planned: { date: shift.date } });
    expect(row({ clockEnabled: false }).note).not.toMatch(/sans entrée|Présence à confirmer|Journée à vérifier/);
    expect(row({ clockEnabled: false, punches: [point('IN', '2030-01-07T08:00:00Z')] })).toMatchObject({ state: 'WORKING', source: 'punches' });
    const requests = new Map([['p', [{ startDate: '2030-01-07', endDate: '2030-01-07', startPart: 'FULL', endPart: 'FULL', status: 'APPROVED' }]]]) as Parameters<typeof buildTeamAttendanceNow>[0]['requests'];
    expect(row({ clockEnabled: false, requests })).toMatchObject({ state: 'PLANNED_ABSENCE', source: 'confirmed_leave' });
  });
  it('utilise la demi-journée locale pour absence confirmée, sans interpréter les demandes en attente', () => {
    const request = { startDate: '2030-01-07', endDate: '2030-01-07', startPart: 'AFTERNOON', endPart: 'AFTERNOON', status: 'CANCELLATION_PENDING' };
    const requests = new Map([['p', [request]]]) as Parameters<typeof buildTeamAttendanceNow>[0]['requests'];
    expect(row({ requests }).state).toBe('EXPECTED');
    expect(row({ now: at('2030-01-07T11:00:00Z'), requests })).toMatchObject({ state: 'PLANNED_ABSENCE', source: 'confirmed_leave' });
    expect(row({ now: at('2030-01-07T11:00:00Z'), requests: new Map([['p', [{ ...request, status: 'PENDING' }]]]) as typeof requests }).state).toBe('EXPECTED');
  });
  it('une entrée ouverte prévaut sur une absence planifiée et signale la contradiction', () => {
    const requests = new Map([['p', [{ startDate: '2030-01-07', endDate: '2030-01-07', startPart: 'FULL', endPart: 'FULL', status: 'APPROVED' }]]]) as Parameters<typeof buildTeamAttendanceNow>[0]['requests'];
    const result = row({ requests, punches: [point('IN', '2030-01-07T08:00:00Z')] });
    expect(result.state).toBe('WORKING'); expect(result.note).toContain('absence confirmée');
  });
  it('conserve le jour et la durée réelle d’une nuit publiée à travers le passage heure d’hiver', () => {
    const night = { ...shift, date: '2030-10-26', startsAt: at('2030-10-26T20:00:00Z'), endsAt: at('2030-10-27T05:00:00Z') };
    const entry = { ...point('IN', '2030-10-26T20:00:00Z'), workDate: '2030-10-26' };
    expect(row({ now: at('2030-10-27T02:30:00Z'), shifts: [night], punches: [entry] })).toMatchObject({ state: 'WORKING', workDate: '2030-10-26', workedMilliseconds: 390 * 60000 });
  });
  it('une entrée d’un autre jour sans service nocturne courant reste à vérifier', () => {
    const result = row({ punches: [point('IN', '2030-01-04T08:00:00Z')] });
    expect(result).toMatchObject({ state: 'REVIEW', workDate: '2030-01-04', workedMilliseconds: null }); expect(result.note).toContain('2030-01-04');
  });
  it('réserve la situation actuelle aux rattachements actifs, avec exception du service de nuit commencé avant la fin', () => {
    const secondary = { ...person, primaryTeamId: null, memberships: [{ teamId: 'team', startDate: '2030-01-01', endDate: '2030-01-06' }] };
    expect(row({ people: [secondary] })).toBeUndefined();
    const night = { ...shift, date: '2030-01-06', startsAt: at('2030-01-06T22:00:00Z'), endsAt: at('2030-01-07T11:00:00Z') };
    expect(row({ people: [secondary], shifts: [night] })).toMatchObject({ state: 'EXPECTED', workDate: '2030-01-06' });
    expect(row({ people: [{ ...secondary, memberships: [{ teamId: 'team', startDate: '2030-01-08', endDate: null }] }] })).toBeUndefined();
  });
  it('ne prétend pas une présence ici lorsqu’une autre équipe détient la dernière session ouverte', () => {
    const elsewhere = { ...point('IN', '2030-01-07T09:00:00Z'), teamId: 'private-team-id' };
    const result = row({ punches: [point('IN', '2030-01-07T08:00:00Z'), elsewhere] });
    expect(result).toMatchObject({ state: 'OTHER_TEAM', otherTeamName: null, lastEvent: null, workedMilliseconds: null });
    expect(JSON.stringify(result)).not.toContain('private-team-id');
    expect(row({ punches: [elsewhere], managedTeamNames: new Map([['private-team-id', 'Équipe autorisée']]) }).otherTeamName).toBe('Équipe autorisée');
  });
  it('applique la correction approuvée la plus récente sans exposer son motif, et ajoute les nouvelles traces', () => {
    const entry = point('IN', '2030-01-07T08:00:00Z');
    const correction: TeamNowCorrection = { id: 'c', userId: 'p', teamId: 'team', workDate: '2030-01-07', timeZone: 'Europe/Paris', status: 'APPROVED', reviewedAt: now - 1, createdAt: now - 2,
      proposedPunches: { points: [{ kind: 'IN', at: entry.at }, { kind: 'OUT', at: at('2030-01-07T09:00:00Z') }], sourcePunchIds: [entry.id] } };
    expect(row({ punches: [entry], corrections: [correction] })).toMatchObject({ state: 'OUT', source: 'approved_correction' });
    const next = { ...point('IN', '2030-01-07T09:30:00Z', 'next'), recordedAt: now - 1 };
    expect(row({ punches: [entry, next], corrections: [correction] })).toMatchObject({ state: 'WORKING', workedMilliseconds: 90 * 60000 });
    expect(row({ punches: [entry], corrections: [{ ...correction, status: 'PENDING' }] })).toMatchObject({ state: 'WORKING', pendingCorrections: 1, correctionDates: ['2030-01-07'] });
  });
  it('les compteurs comptent une seule fois chaque personne réellement dans le périmètre', () => {
    const result = buildTeamAttendanceNow({ ...base, people: [person, { ...person, id: 'q' }], shifts: [shift] });
    expect(result.counts.EXPECTED).toBe(1); expect(result.counts.REST).toBe(1);
    expect(Object.values(result.counts).reduce((a, b) => a + b, 0)).toBe(result.rows.length);
  });
});

describe('sources de correction partagées', () => {
  const raw = [point('IN', '2030-01-07T08:00:00Z'), point('OUT', '2030-01-07T09:00:00Z')];
  it.each([null, NaN, Infinity])('refuse une date de décision absente ou invalide (%s), quel que soit le format', (reviewedAt) => {
    for (const proposedPunches of [[], { points: [], sourcePunchIds: [] }]) {
      expect(() => resolveAttendancePoints(raw, { proposedPunches, reviewedAt })).toThrow(/correction.*date.*Contactez un administrateur/i);
    }
  });
  it('clone les sources et distingue les identifiants même avec horloges identiques', () => {
    const proposal = { points: [], sourcePunchIds: [raw[0].id] };
    const before = JSON.stringify({ raw, proposal });
    const resolved = resolveAttendancePoints(raw, { proposedPunches: proposal, reviewedAt: raw[1].recordedAt });
    expect(resolved).toEqual([{ id: raw[1].id, kind: 'OUT', at: raw[1].at }]);
    resolved.push({ kind: 'IN', at: now });
    expect(JSON.stringify({ raw, proposal })).toBe(before);
  });
  it('préserve la convention des anciennes corrections au format tableau', () => {
    expect(resolveAttendancePoints(raw, { proposedPunches: [], reviewedAt: raw[0].recordedAt })).toEqual([{ id: raw[1].id, kind: 'OUT', at: raw[1].at }]);
  });
  it('refuse une source enregistrée incohérente au lieu de fabriquer une absence', () => {
    expect(() => resolveAttendancePoints(raw, { proposedPunches: { points: 'broken', sourcePunchIds: [] }, reviewedAt: now })).toThrow('illisible');
  });
});
