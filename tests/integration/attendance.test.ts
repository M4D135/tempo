import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/server/db';
import type { SafeUser } from '@/server/auth';
import { saveAttendancePolicy as savePolicy, recordAttendancePunch, recordWebAttendance, getAttendanceDay, getCurrentAttendanceClock, getPersonalAttendanceCurrent, requestAttendanceCorrection, reviewAttendanceCorrection, approveAttendanceDay, attendanceWorkspace } from '@/server/services/attendance';
import { getAttendanceAdmin } from '@/server/services/attendance-admin';
import { withSerializable } from '@/server/services/transactions';
import { lockTeamOperations } from '@/server/services/team-operations-lock';
import { listAttendanceManagedTeams } from '@/server/services/attendance-access';
import { getMyOperations } from '@/server/services/operations-overview';

const run = `clock-${Date.now()}`;
const date = '2026-01-07';
const at = (hour: string, day = date) => new Date(`${day}T${hour}:00Z`);
const points = (from = '08:00', to = '17:00') => [{ kind: 'IN' as const, at: at(from).getTime() }, { kind: 'OUT' as const, at: at(to).getTime() }];
const config = { effectiveFrom: '2025-01-01', timeZone: 'Europe/Paris', attendanceEnabled: true, webClockEnabled: true, workDayStartMinutes: 0, attendanceToleranceMinutes: 5 };

const saveAttendancePolicy = (actor: SafeUser, teamId: string, version: number, input: typeof config) => savePolicy(actor, teamId, version, { ...input, effectiveFrom: version > 0 && input.effectiveFrom === '2025-01-01' ? date : input.effectiveFrom }, at('00:00'));

describe.skipIf(!process.env.DATABASE_URL)('pointage transactionnel réel, base synthétique', () => {
  let org = ''; let foreignOrg = ''; let team = ''; let otherTeam = ''; let foreignTeam = '';
  let manager: SafeUser; let admin: SafeUser; let staff: SafeUser; let other: SafeUser; let foreign: SafeUser;
  async function clear() {
    if (!org) return;
    const where = { organizationId: { in: [org, foreignOrg] } };
    await db.attendanceDayApproval.deleteMany({ where }); await db.attendanceCorrection.deleteMany({ where }); await db.attendancePunch.deleteMany({ where });
    await db.timeClockBadge.deleteMany({ where }); await db.timeClockDevice.deleteMany({ where }); await db.teamAttendancePolicy.deleteMany({ where });
    await db.notification.deleteMany({ where: { user: where } });
    await db.teamShift.deleteMany({ where }); await db.teamPlanningDraft.deleteMany({ where }); await db.auditEvent.deleteMany({ where });
  }
  beforeAll(async () => {
    org = (await db.organization.create({ data: { slug: run, name: run } })).id;
    foreignOrg = (await db.organization.create({ data: { slug: `${run}-foreign`, name: 'Tenant étranger synthétique' } })).id;
    const person = (name: string, organizationId = org) => db.user.create({ data: { organizationId, email: `${run}-${name}@example.invalid`, firstName: name, lastName: 'Synthétique' } });
    manager = await person('manager'); staff = await person('staff'); other = await person('other'); foreign = await person('foreign', foreignOrg);
    admin = await db.user.create({ data: { organizationId: org, email: `${run}-admin@example.invalid`, firstName: 'Admin', lastName: 'Synthétique', isSuperAdmin: true } });
    await db.userPermissionOverride.createMany({ data: [{ userId: manager.id, permission: 'coverage.rule.manage.assigned', effect: 'ALLOW' }, { userId: manager.id, permission: 'team.manage', effect: 'DENY' }] });
    team = (await db.team.create({ data: { organizationId: org, name: 'Horaires synthétiques', managerId: manager.id } })).id;
    otherTeam = (await db.team.create({ data: { organizationId: org, name: 'Autre équipe synthétique' } })).id;
    foreignTeam = (await db.team.create({ data: { organizationId: foreignOrg, name: 'Étrangère synthétique' } })).id;
    staff = await db.user.update({ where: { id: staff.id }, data: { primaryTeamId: team } });
    other = await db.user.update({ where: { id: other.id }, data: { primaryTeamId: otherTeam } });
    foreign = await db.user.update({ where: { id: foreign.id }, data: { primaryTeamId: foreignTeam } });
    await db.teamMembership.create({ data: { teamId: otherTeam, userId: staff.id } });
  });
  beforeEach(async () => { await clear(); await saveAttendancePolicy(manager, team, 0, config); await saveAttendancePolicy(admin, otherTeam, 0, config); });
  afterAll(async () => {
    await clear();
    const where = { organizationId: { in: [org, foreignOrg] } };
    await db.user.updateMany({ where, data: { primaryTeamId: null } });
    await db.team.deleteMany({ where }); await db.user.deleteMany({ where }); await db.organization.deleteMany({ where: { id: { in: [org, foreignOrg] } } });
  });
  const displayedTokens = new Map<string, string>();
  beforeEach(() => displayedTokens.clear());
  async function currentClock(actor: SafeUser, input: { teamId: string; kind: 'IN' | 'OUT' | 'BREAK_START' | 'BREAK_END'; eventId: string }, now: Date) {
    const key = [actor.id, input.teamId, input.eventId].join(':');
    const snapshotToken = displayedTokens.get(key) ?? (await getCurrentAttendanceClock(actor, input.teamId, now)).snapshotToken;
    displayedTokens.set(key, snapshotToken);
    return recordWebAttendance(actor, { ...input, snapshotToken }, now);
  }
  const clock = (kind: 'IN' | 'OUT' | 'BREAK_START' | 'BREAK_END', time: string, eventId = time) => currentClock(staff, { teamId: team, kind, eventId }, at(time));

  it('ouvre par défaut le pointage de l’équipe principale, comme la carte d’accueil', async () => {
    const home = await getPersonalAttendanceCurrent(staff);
    const workspace = await attendanceWorkspace(staff);
    expect(home?.teamId).toBe(team);
    expect(workspace.teamId).toBe(team);
    expect((await attendanceWorkspace(staff, otherTeam)).teamId).toBe(otherTeam);
    await currentClock(staff, { teamId: otherTeam, kind: 'IN', eventId: 'open-secondary-default' }, at('08:00'));
    expect((await attendanceWorkspace(staff)).teamId).toBe(otherTeam);
  });

  it('rattache une entrée après minuit au service de nuit publié qui est en cours', async () => {
    const draft = await db.teamPlanningDraft.create({ data: { organizationId: org, teamId: team, startDate: date, endDate: date, configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED', createdById: manager.id, publishedById: manager.id, publishedAt: at('12:00') } });
    await db.teamShift.create({ data: { organizationId: org, teamId: team, draftId: draft.id, userId: staff.id, date, slotCode: 'NIGHT', positionCode: 'TEST', startMinute: 1320, endMinute: 360, endDayOffset: 1, timeZone: 'Europe/Paris', startsAt: at('21:00'), endsAt: at('05:00', '2026-01-08'), active: true } });
    const now = at('00:30', '2026-01-08');
    const displayed = await getCurrentAttendanceClock(staff, team, now);
    expect(displayed.workDate).toBe(date);
    expect(displayed.expected).toMatchObject({ expectedMinutes: 480, plannedStartAt: at('21:00').toISOString(), plannedEndAt: at('05:00', '2026-01-08').toISOString() });
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now);
    try { expect((await attendanceWorkspace(staff, team)).date).toBe(date); }
    finally { vi.useRealTimers(); }
    const recorded = await recordWebAttendance(staff, { teamId: team, kind: 'IN', eventId: 'late-night-entry', snapshotToken: displayed.snapshotToken }, now);
    expect(recorded.workDate).toBe(date);
    expect((await getAttendanceDay(staff, team, staff.id, date)).raw).toHaveLength(1);
    expect((await getAttendanceDay(staff, team, staff.id, '2026-01-08')).raw).toHaveLength(0);
    await currentClock(staff, { teamId: team, kind: 'OUT', eventId: 'late-night-out' }, at('04:00', '2026-01-08'));
    const day = await getAttendanceDay(staff, team, staff.id, date);
    const originalRaw = await db.attendancePunch.findMany({ where: { organizationId: org }, orderBy: { id: 'asc' } });
    const correction = await requestAttendanceCorrection(staff, { teamId: team, workDate: date, fingerprint: day.fingerprint,
      points: [{ kind: 'IN', at: now.getTime() }, { kind: 'OUT', at: at('04:30', '2026-01-08').getTime() }], reason: 'Sortie du service nocturne à préciser' }, at('05:00', '2026-01-08'));
    await reviewAttendanceCorrection(manager, { correctionId: correction.id, expectedVersion: 1, fingerprint: day.fingerprint, approve: true });
    expect((await getAttendanceDay(staff, team, staff.id, date)).analysis.workedMilliseconds).toBe(240 * 60_000);
    expect(await db.attendancePunch.findMany({ where: { organizationId: org }, orderBy: { id: 'asc' } })).toEqual(originalRaw);
  });

  it('un poste publié avant la frontière horaire utilise son jour et la révision de ce jour', async () => {
    const serviceDate = '2026-01-08';
    const revision = await saveAttendancePolicy(manager, team, 1, { ...config, effectiveFrom: serviceDate, workDayStartMinutes: 360 });
    const draft = await db.teamPlanningDraft.create({ data: { organizationId: org, teamId: team, startDate: serviceDate, endDate: serviceDate, configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED', createdById: manager.id } });
    await db.teamShift.create({ data: { organizationId: org, teamId: team, draftId: draft.id, userId: staff.id, date: serviceDate, slotCode: 'EARLY', positionCode: 'TEST', startMinute: 300, endMinute: 780, timeZone: 'Europe/Paris', startsAt: at('04:00', serviceDate), endsAt: at('12:00', serviceDate), active: true } });
    const now = at('04:30', serviceDate);
    const clock = await getCurrentAttendanceClock(staff, team, now);
    expect(clock).toMatchObject({ workDate: serviceDate, expected: { expectedMinutes: 480 } });
    const recorded = await recordWebAttendance(staff, { teamId: team, kind: 'IN', eventId: 'early-post', snapshotToken: clock.snapshotToken }, now);
    expect(await db.attendancePunch.findUnique({ where: { id: recorded.id }, select: { workDate: true, policyId: true, occurredAt: true } })).toEqual({ workDate: serviceDate, policyId: revision.id, occurredAt: now });
  });

  it.each(['brouillon', 'désactivé', 'autre personne', 'autre équipe'])(
    'sans service publié applicable (%s), conserve la frontière configurée', async (variant) => {
      const serviceDate = '2026-01-08';
      await saveAttendancePolicy(manager, team, 1, { ...config, effectiveFrom: '2026-01-01', workDayStartMinutes: 360 });
      const targetTeam = variant === 'autre équipe' ? otherTeam : team;
      const draft = await db.teamPlanningDraft.create({ data: { organizationId: org, teamId: targetTeam, startDate: serviceDate, endDate: serviceDate, configVersion: 1, settingsSnapshot: {}, status: variant === 'brouillon' ? 'DRAFT' : 'PUBLISHED', createdById: manager.id } });
      await db.teamShift.create({ data: { organizationId: org, teamId: targetTeam, draftId: draft.id, userId: variant === 'autre personne' ? other.id : staff.id, date: serviceDate, slotCode: 'EARLY', positionCode: 'TEST', startMinute: 300, endMinute: 780, timeZone: 'Europe/Paris', startsAt: at('04:00', serviceDate), endsAt: at('12:00', serviceDate), active: variant !== 'désactivé' } });
      const now = at('04:30', serviceDate);
      const displayed = await getCurrentAttendanceClock(staff, team, now);
      expect(displayed.workDate).toBe(date);
      const recorded = await recordWebAttendance(staff, { teamId: team, kind: 'IN', eventId: 'policy-fallback', snapshotToken: displayed.snapshotToken }, now);
      expect(recorded.workDate).toBe(date);
    });

  it('un service publié ne permet pas de pointer hors de son affectation datée', async () => {
    const serviceDate = '2026-01-08';
    const membership = await db.teamMembership.create({ data: { teamId: team, userId: other.id, startDate: new Date('2026-01-09T00:00:00Z') } });
    try {
      const draft = await db.teamPlanningDraft.create({ data: { organizationId: org, teamId: team, startDate: serviceDate, endDate: serviceDate, configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED', createdById: manager.id } });
      await db.teamShift.create({ data: { organizationId: org, teamId: team, draftId: draft.id, userId: other.id, date: serviceDate, slotCode: 'EARLY', positionCode: 'TEST', startMinute: 300, endMinute: 780, timeZone: 'Europe/Paris', startsAt: at('04:00', serviceDate), endsAt: at('12:00', serviceDate), active: true } });
      await expect(getCurrentAttendanceClock(other, team, at('04:30', serviceDate))).rejects.toMatchObject({ status: 403 });
      expect(await db.attendancePunch.count({ where: { organizationId: org, userId: other.id } })).toBe(0);
    } finally { await db.teamMembership.delete({ where: { id: membership.id } }); }
  });

  it('propose encore l’équipe du service de nuit commencé le dernier jour d’une affectation', async () => {
    const membership = await db.teamMembership.create({ data: { teamId: team, userId: other.id, startDate: new Date('2026-01-07T00:00:00Z'), endDate: new Date('2026-01-07T23:59:59Z') } });
    try {
      const draft = await db.teamPlanningDraft.create({ data: { organizationId: org, teamId: team, startDate: date, endDate: date, configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED', createdById: manager.id } });
      await db.teamShift.create({ data: { organizationId: org, teamId: team, draftId: draft.id, userId: other.id, date, slotCode: 'NIGHT', positionCode: 'TEST', startMinute: 1320, endMinute: 360, endDayOffset: 1, timeZone: 'Europe/Paris', startsAt: at('21:00'), endsAt: at('05:00', '2026-01-08'), active: true } });
      const now = at('00:30', '2026-01-08');
      expect((await getCurrentAttendanceClock(other, team, now)).workDate).toBe(date);
      vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now);
      try {
        expect((await attendanceWorkspace(other, team)).teamId).toBe(team);
        // Le service secondaire n’annule jamais le choix par défaut principal.
        expect((await attendanceWorkspace(other)).teamId).toBe(otherTeam);
        expect((await getPersonalAttendanceCurrent(other))?.teamId).toBe(otherTeam);
        await db.user.update({ where: { id: other.id }, data: { primaryTeamId: null } });
        try {
          expect(await getPersonalAttendanceCurrent(other)).toMatchObject({ teamId: team, workDate: date, allowedKinds: ['IN'] });
        } finally { await db.user.update({ where: { id: other.id }, data: { primaryTeamId: otherTeam } }); }
      } finally { vi.useRealTimers(); }
    } finally { await db.teamMembership.delete({ where: { id: membership.id } }); }
  });

  it('une nouvelle affectation ouvre accueil et badgeuse avant la frontière sans permettre de pointer la veille', async () => {
    await saveAttendancePolicy(manager, team, 1, { ...config, effectiveFrom: '2026-01-01', workDayStartMinutes: 240 });
    await clock('IN', '08:00'); await clock('OUT', '09:00');
    const membership = await db.teamMembership.create({ data: { teamId: team, userId: other.id, startDate: new Date('2026-01-08T00:00:00Z') } });
    await db.user.update({ where: { id: other.id }, data: { primaryTeamId: null } });
    const now = at('00:30', '2026-01-08');
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now);
    try {
      // Le widget d’accueil appelle ce vrai service, sans avaler une erreur.
      expect(await getMyOperations(other)).toEqual({ shifts: [], exchanges: 0, clock: null });
      const workspace = await attendanceWorkspace(other);
      expect(workspace).toMatchObject({ teamId: team, userId: other.id, date, day: null, people: [] });
      const displayed = await getCurrentAttendanceClock(other, team, now);
      expect(displayed).toMatchObject({ teamId: team, workDate: date, allowedKinds: [], lastPoint: null });
      expect(displayed.disabledReason).toMatch(/rattachement/);
      await expect(recordWebAttendance(other, { teamId: team, kind: 'IN', eventId: 'before-membership-day', snapshotToken: displayed.snapshotToken }, now)).rejects.toMatchObject({ status: 403 });
      await expect(getAttendanceDay(other, team, other.id, date)).rejects.toMatchObject({ status: 403 });
      await expect(getAttendanceDay(other, team, staff.id, date)).rejects.toMatchObject({ status: 403 });
      await expect(getCurrentAttendanceClock(other, foreignTeam, now)).rejects.toMatchObject({ status: 404 });
      expect(await db.attendancePunch.count({ where: { organizationId: org, userId: other.id } })).toBe(0);
      const afterBoundary = at('03:30', '2026-01-08');
      const ready = await getCurrentAttendanceClock(other, team, afterBoundary);
      expect(ready).toMatchObject({ workDate: '2026-01-08', allowedKinds: ['IN'], disabledReason: null });
      expect(await recordWebAttendance(other, { teamId: team, kind: 'IN', eventId: 'after-membership-day', snapshotToken: ready.snapshotToken }, afterBoundary)).toMatchObject({ workDate: '2026-01-08' });
    } finally {
      vi.useRealTimers();
      await db.user.update({ where: { id: other.id }, data: { primaryTeamId: otherTeam } });
      await db.teamMembership.delete({ where: { id: membership.id } });
    }
  });

  it('refuse l’entrée d’un ancien onglet même après un cycle complet terminé ailleurs', async () => {
    const displayed = await getCurrentAttendanceClock(staff, team, at('07:00'));
    const staleInput = { teamId: team, kind: 'IN' as const, eventId: 'stale-in', snapshotToken: displayed.snapshotToken };
    await clock('IN', '08:00'); await clock('OUT', '09:00');
    await expect(recordWebAttendance(staff, staleInput, at('10:00'))).rejects.toMatchObject({ code: 'stale_clock', status: 409 });
    expect(await db.attendancePunch.count({ where: { organizationId: org } })).toBe(2);
  });

  it('refuse la sortie d’un ancien onglet qui fermerait une nouvelle présence', async () => {
    await clock('IN', '08:00');
    const displayed = await getCurrentAttendanceClock(staff, team, at('08:30'));
    const staleInput = { teamId: team, kind: 'OUT' as const, eventId: 'stale-out', snapshotToken: displayed.snapshotToken };
    await clock('OUT', '09:00'); await clock('IN', '10:00');
    await expect(recordWebAttendance(staff, staleInput, at('11:00'))).rejects.toMatchObject({ code: 'stale_clock', status: 409 });
    expect((await getCurrentAttendanceClock(staff, team, at('11:00'))).state).toBe('WORKING');
    expect(await db.attendancePunch.count({ where: { organizationId: org } })).toBe(3);
  });

  it('rend la confirmation originale lors d’une reprise réseau après d’autres pointages', async () => {
    const { snapshotToken } = await getCurrentAttendanceClock(staff, team, at('07:55'));
    const input = { teamId: team, kind: 'IN' as const, eventId: 'network-retry', snapshotToken };
    const first = await recordWebAttendance(staff, input, at('08:00'));
    await clock('OUT', '09:00'); await clock('IN', '10:00');
    const replay = await recordWebAttendance(staff, input, at('11:00'));
    expect(replay).toEqual({ ...first, replayed: true });
    expect(replay).toMatchObject({ kind: 'IN', occurredAt: at('08:00').toISOString(), workDate: date });
    expect(await db.attendancePunch.count({ where: { organizationId: org } })).toBe(3);
    expect(await db.auditEvent.count({ where: { organizationId: org, action: 'attendance.punch.recorded' } })).toBe(3);
    await expect(recordWebAttendance(staff, { ...input, kind: 'OUT' }, at('12:00'))).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect((await getCurrentAttendanceClock(staff, team, at('12:00'))).state).toBe('WORKING');
  });

  it('une double soumission identique crée un pointage et retourne deux confirmations cohérentes', async () => {
    const { snapshotToken } = await getCurrentAttendanceClock(staff, team, at('07:55'));
    const input = { teamId: team, kind: 'IN' as const, eventId: 'concurrent-retry', snapshotToken };
    const results = await Promise.all([recordWebAttendance(staff, input, at('08:00')), recordWebAttendance(staff, input, at('08:00'))]);
    expect(new Set(results.map((result) => result.id)).size).toBe(1);
    expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
    expect(await db.attendancePunch.count({ where: { organizationId: org } })).toBe(1);
  });

  it('un formulaire sans état affiché doit être rechargé avant toute écriture', async () => {
    await expect(recordWebAttendance(staff, { teamId: team, kind: 'IN', eventId: 'missing-state', snapshotToken: '' }, at('08:00'))).rejects.toMatchObject({ code: 'stale_clock' });
    expect(await db.attendancePunch.count({ where: { organizationId: org } })).toBe(0);
  });

  it('le DTO courant avance les durées sans écrire ni faire varier le token avec l’horloge seule', async () => {
    await clock('IN', '08:00'); await clock('BREAK_START', '12:00');
    const before = await db.attendancePunch.findMany({ where: { organizationId: org }, orderBy: { id: 'asc' } });
    const first = await getCurrentAttendanceClock(staff, team, at('12:30'));
    const later = await getCurrentAttendanceClock(staff, team, at('12:45'));
    expect(first).toMatchObject({ state: 'BREAK', workDate: date, timeZone: 'Europe/Paris', serverNow: at('12:30').toISOString(),
      workedMilliseconds: 4 * 60 * 60000, breakMilliseconds: 30 * 60000, allowedKinds: ['BREAK_END', 'OUT'], disabledReason: null,
      lastPoint: { kind: 'BREAK_START', at: at('12:00').toISOString() } });
    expect(later.snapshotToken).toBe(first.snapshotToken);
    expect(later.breakMilliseconds).toBe(45 * 60000);
    expect(await getPersonalAttendanceCurrent(staff, at('12:30'))).toEqual(first);
    expect(await db.attendancePunch.findMany({ where: { organizationId: org }, orderBy: { id: 'asc' } })).toEqual(before);
    expect(first).not.toHaveProperty('corrections'); expect(first).not.toHaveProperty('raw'); expect(first).not.toHaveProperty('userId');
  });

  it('le DTO courant garde l’autre équipe ouverte visible sans autoriser une seconde entrée', async () => {
    await currentClock(staff, { teamId: otherTeam, kind: 'IN', eventId: 'other-team-current' }, at('08:00'));
    const displayed = await getCurrentAttendanceClock(staff, team, at('09:00'));
    expect(displayed).toMatchObject({ allowedKinds: [], openInOtherTeam: { id: otherTeam, name: 'Autre équipe synthétique', workDate: date } });
    expect(displayed.disabledReason).toMatch(/autre équipe/);
    expect((await getPersonalAttendanceCurrent(staff, at('09:00')))?.teamId).toBe(otherTeam);
  });

  it('le DTO reste borné au tenant et à l’affectation datée, même avec une permission administrateur', async () => {
    await expect(getCurrentAttendanceClock(admin, foreignTeam, at('08:00'))).rejects.toMatchObject({ status: 404 });
    await expect(getCurrentAttendanceClock({ ...admin, organizationId: foreignOrg }, foreignTeam, at('08:00'))).rejects.toMatchObject({ status: 403 });
    await expect(getCurrentAttendanceClock(other, team, at('08:00'))).rejects.toMatchObject({ status: 403 });
    const membership = await db.teamMembership.create({ data: { userId: other.id, teamId: team, startDate: new Date('2026-01-10T00:00:00Z'), endDate: new Date('2026-01-15T23:59:59Z') } });
    try {
      await expect(getCurrentAttendanceClock(other, team, at('08:00'))).rejects.toMatchObject({ status: 403 });
      expect((await getCurrentAttendanceClock(other, team, at('08:00', '2026-01-12'))).allowedKinds).toEqual(['IN']);
      await expect(getCurrentAttendanceClock(other, team, at('08:00', '2026-01-16'))).rejects.toMatchObject({ status: 403 });
    } finally { await db.teamMembership.delete({ where: { id: membership.id } }); }
  });

  it('une correction approuvée invalide l’état affiché et conserve les sources exactes', async () => {
    await clock('IN', '08:00'); await clock('OUT', '09:00');
    const displayed = await getCurrentAttendanceClock(staff, team, at('10:00'));
    const day = await getAttendanceDay(staff, team, staff.id, date);
    const correction = await requestAttendanceCorrection(staff, { teamId: team, workDate: date, fingerprint: day.fingerprint, points: points('08:00', '10:00'), reason: 'Correction synthétique validée ailleurs' });
    await reviewAttendanceCorrection(manager, { correctionId: correction.id, expectedVersion: 1, fingerprint: day.fingerprint, approve: true });
    await expect(recordWebAttendance(staff, { teamId: team, kind: 'IN', eventId: 'before-correction', snapshotToken: displayed.snapshotToken }, at('11:00'))).rejects.toMatchObject({ code: 'stale_clock' });
    expect((await getCurrentAttendanceClock(staff, team, at('11:00'))).workedMilliseconds).toBe(120 * 60000);
    expect(await db.attendancePunch.count({ where: { organizationId: org } })).toBe(2);
  });

  it('enregistre les pauses, les millisecondes réelles et une reprise web sans doublon', async () => {
    const first = await clock('IN', '08:00');
    const replay = await clock('IN', '08:00');
    expect(replay).toMatchObject({ id: first.id, replayed: true });
    await clock('BREAK_START', '12:00'); await clock('BREAK_END', '12:30'); await clock('OUT', '16:00');
    const day = await getAttendanceDay(staff, team, staff.id, date);
    expect(day.analysis.workedMilliseconds).toBe(450 * 60000); expect(day.analysis.breakMilliseconds).toBe(30 * 60000);
    expect(day.variance.status).toBe('NO_PLAN'); expect(day.raw).toHaveLength(4);
    await expect(currentClock(staff, { teamId: team, kind: 'OUT', eventId: '08:00' }, at('17:00'))).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });
  it('refuse deux entrées concurrentes, y compris deux équipes de la même personne', async () => {
    const results = await Promise.allSettled([clock('IN', '08:00', 'a'), currentClock(staff, { teamId: otherTeam, kind: 'IN', eventId: 'b' }, at('08:00'))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await db.attendancePunch.count({ where: { organizationId: org } })).toBe(1);
  });
  it('conserve la journée et le fuseau de l’entrée de nuit même après désactivation', async () => {
    await currentClock(staff, { teamId: team, kind: 'IN', eventId: 'night-in' }, new Date('2026-01-07T22:00:00Z'));
    await saveAttendancePolicy(manager, team, 1, { ...config, effectiveFrom: '2026-01-08', timeZone: 'UTC', attendanceEnabled: false });
    const night = await getCurrentAttendanceClock(staff, team, new Date('2026-01-08T05:00:00Z'));
    expect(night).toMatchObject({ workDate: date, timeZone: 'Europe/Paris', state: 'WORKING', disabledReason: null, workedMilliseconds: 7 * 60 * 60000 });
    expect((await attendanceWorkspace(staff, team)).date).toBe(date);
    await currentClock(staff, { teamId: team, kind: 'OUT', eventId: 'night-out' }, new Date('2026-01-08T05:00:00Z'));
    const raw = await db.attendancePunch.findMany({ where: { organizationId: org }, orderBy: { occurredAt: 'asc' } });
    expect(raw.map((p) => [p.workDate, p.timeZone, p.policyId])).toEqual([[date, 'Europe/Paris', raw[0].policyId], [date, 'Europe/Paris', raw[0].policyId]]);
    await expect(currentClock(staff, { teamId: team, kind: 'IN', eventId: 'next' }, new Date('2026-01-08T08:00:00Z'))).rejects.toMatchObject({ status: 403 });
  });
  it('garde les permissions fraîches, le rattachement et le tenant même pour admin', async () => {
    expect((await listAttendanceManagedTeams(manager)).map((t) => t.id)).toEqual([team]);
    await expect(saveAttendancePolicy(manager, otherTeam, 1, config)).rejects.toMatchObject({ status: 403 });
    await expect(saveAttendancePolicy(admin, foreignTeam, 0, config)).rejects.toMatchObject({ status: 404 });
    await expect(getAttendanceDay(staff, team, manager.id, date)).rejects.toMatchObject({ status: 403 });
    await expect(currentClock(other, { teamId: team, kind: 'IN', eventId: 'foreign-member' }, at('08:00'))).rejects.toMatchObject({ status: 403 });
    await expect(saveAttendancePolicy({ ...admin, organizationId: foreignOrg }, foreignTeam, 0, config)).rejects.toMatchObject({ status: 404 });
  });
  it('versionne les règles sans écraser les révisions et refuse la concurrence', async () => {
    await saveAttendancePolicy(manager, team, 1, { ...config, effectiveFrom: '2026-02-01', webClockEnabled: false });
    await expect(saveAttendancePolicy(manager, team, 1, config)).rejects.toMatchObject({ code: 'stale_policy' });
    expect(await db.teamAttendancePolicy.count({ where: { teamId: team } })).toBe(2);
    await clock('IN', '08:00');
  });
  it('corrige après validation sans toucher les événements bruts puis invalide la validation si sources changent', async () => {
    await clock('IN', '08:00'); await clock('OUT', '16:00');
    const before = await db.attendancePunch.findMany({ where: { organizationId: org }, orderBy: { id: 'asc' } });
    const day = await getAttendanceDay(staff, team, staff.id, date);
    const correction = await requestAttendanceCorrection(staff, { teamId: team, workDate: date, fingerprint: day.fingerprint, points: points(), reason: 'Sortie mal saisie, exemple synthétique' });
    await expect(reviewAttendanceCorrection(staff, { correctionId: correction.id, expectedVersion: 1, fingerprint: day.fingerprint, approve: true })).rejects.toMatchObject({ status: 403 });
    await reviewAttendanceCorrection(manager, { correctionId: correction.id, expectedVersion: 1, fingerprint: day.fingerprint, approve: true });
    expect(await db.notification.count({ where: { userId: manager.id, type: 'attendance_correction_requested' } })).toBe(1);
    expect(await db.notification.count({ where: { userId: staff.id, type: 'attendance_decision' } })).toBe(1);
    expect(await db.emailOutbox.count({ where: { organizationId: org } })).toBe(0);
    const corrected = await getAttendanceDay(manager, team, staff.id, date);
    expect(corrected.analysis.workedMilliseconds).toBe(540 * 60000);
    expect(await db.attendancePunch.findMany({ where: { organizationId: org }, orderBy: { id: 'asc' } })).toEqual(before);
    await approveAttendanceDay(manager, { teamId: team, userId: staff.id, workDate: date, fingerprint: corrected.fingerprint, expectedVersion: 0 });
    expect((await getAttendanceDay(staff, team, staff.id, date)).approval?.current).toBe(true);
    expect((await db.attendanceDayApproval.findFirst({ where: { organizationId: org } }))?.approvedMilliseconds).toBe(BigInt(32400000));
    await saveAttendancePolicy(manager, team, 1, { ...config, attendanceToleranceMinutes: 1 });
    expect((await getAttendanceDay(staff, team, staff.id, date)).policy?.attendanceToleranceMinutes).toBe(5);
    await clock('IN', '18:00'); await clock('OUT', '19:00');
    expect((await getAttendanceDay(staff, team, staff.id, date)).approval?.current).toBe(false);
  });
  it('une nouvelle donnée empêche l’approbation d’une proposition dépassée, mais permet son refus', async () => {
    await clock('IN', '08:00');
    const day = await getAttendanceDay(staff, team, staff.id, date);
    const c = await requestAttendanceCorrection(staff, { teamId: team, workDate: date, fingerprint: day.fingerprint, points: points(), reason: 'Oubli de sortie' });
    await clock('OUT', '16:00');
    const latest = await getAttendanceDay(manager, team, staff.id, date);
    await expect(reviewAttendanceCorrection(manager, { correctionId: c.id, expectedVersion: 1, fingerprint: latest.fingerprint, approve: true })).rejects.toMatchObject({ code: 'stale_attendance' });
    await reviewAttendanceCorrection(manager, { correctionId: c.id, expectedVersion: 1, fingerprint: latest.fingerprint, approve: false });
  });
  it('refuse une correction qui chevauche un autre service et ne copie aucun motif dans l’audit', async () => {
    await currentClock(staff, { teamId: otherTeam, kind: 'IN', eventId: 'other-in' }, at('08:00'));
    const day = await getAttendanceDay(staff, team, staff.id, date);
    await expect(requestAttendanceCorrection(staff, { teamId: team, workDate: date, fingerprint: day.fingerprint, points: points(), reason: 'SECRET_RAISON_SYNTHETIQUE' })).rejects.toMatchObject({ code: 'attendance_overlap' });
    expect(JSON.stringify(await db.auditEvent.findMany({ where: { organizationId: org } }))).not.toContain('SECRET_RAISON_SYNTHETIQUE');
  });
  it('une correction approuvée ne cache pas un nouveau service de la même journée', async () => {
    await clock('IN', '08:00'); await clock('OUT', '10:00');
    const day = await getAttendanceDay(staff, team, staff.id, date);
    const c = await requestAttendanceCorrection(staff, { teamId: team, workDate: date, fingerprint: day.fingerprint, points: points('08:00', '11:00'), reason: 'Correction synthétique' });
    await reviewAttendanceCorrection(manager, { correctionId: c.id, expectedVersion: 1, fingerprint: day.fingerprint, approve: true });
    await clock('IN', '12:00'); await clock('OUT', '13:00');
    expect((await getAttendanceDay(staff, team, staff.id, date)).analysis.workedMilliseconds).toBe(240 * 60000);
  });
  it('refuse toute nouvelle source externe à l’exécution, même pour une ancienne clé existante', async () => {
    const policy = await db.teamAttendancePolicy.findFirstOrThrow({ where: { teamId: team } });
    const legacy = await db.attendancePunch.create({ data: {
      organizationId: org, teamId: team, userId: staff.id, kind: 'IN', occurredAt: at('08:00'),
      workDate: date, timeZone: policy.timeZone, source: 'DEVICE', sourceKey: 'legacy-device-event',
      payloadHash: 'historical-payload', policyId: policy.id,
    } });
    for (const sourceKey of ['legacy-device-event', 'new-device-event']) {
      const untypedInput = { organizationId: org, teamId: team, userId: staff.id, kind: 'OUT', occurredAt: at('16:00'),
        source: 'DEVICE', sourceKey, payloadHash: 'historical-payload' };
      await expect(withSerializable(async (tx) => {
        await lockTeamOperations(tx, org, team, [staff.id]);
        return recordAttendancePunch(tx, untypedInput as Parameters<typeof recordAttendancePunch>[1]);
      })).rejects.toMatchObject({ status: 403 });
    }
    expect(await db.attendancePunch.findMany({ where: { organizationId: org } })).toEqual([legacy]);
  });

  it('conserve les anciens pointages externes, leur fermeture web et leurs corrections', async () => {
    const policy = await db.teamAttendancePolicy.findFirstOrThrow({ where: { teamId: team } });
    await db.teamAttendancePolicy.update({ where: { id: policy.id }, data: { webClockEnabled: false, deviceClockEnabled: true } });
    const legacy = await db.attendancePunch.create({ data: {
      organizationId: org, teamId: team, userId: staff.id, kind: 'IN', occurredAt: at('08:00'),
      workDate: date, timeZone: policy.timeZone, source: 'DEVICE', sourceKey: 'legacy-in',
      payloadHash: 'historical-payload', policyId: policy.id,
    } });
    expect((await attendanceWorkspace(staff, team, date)).open).toMatchObject({ teamId: team, state: 'WORKING' });
    await clock('OUT', '16:00');
    const day = await getAttendanceDay(staff, team, staff.id, date);
    expect(day.raw.map((p) => p.source)).toEqual(['DEVICE', 'WEB']);
    expect(day.analysis.workedMilliseconds).toBe(480 * 60000);
    const correction = await requestAttendanceCorrection(staff, { teamId: team, workDate: date, fingerprint: day.fingerprint, points: points(), reason: 'Correction de trace historique synthétique' });
    await reviewAttendanceCorrection(manager, { correctionId: correction.id, expectedVersion: 1, fingerprint: day.fingerprint, approve: true });
    expect((await getAttendanceDay(staff, team, staff.id, date)).analysis.workedMilliseconds).toBe(540 * 60000);
    expect(await db.attendancePunch.findUnique({ where: { id: legacy.id } })).toEqual(legacy);
    const legacyOptions = { ...config, effectiveFrom: date, deviceClockEnabled: true };
    const next = await savePolicy(manager, team, 1, legacyOptions, at('00:00'));
    expect(next.deviceClockEnabled).toBe(false);
    expect((await db.teamAttendancePolicy.findUniqueOrThrow({ where: { id: policy.id } })).deviceClockEnabled).toBe(true);
  });

  it('administration limitée aux équipes autorisées et aux seuls paramètres web', async () => {
    await db.teamAttendancePolicy.create({ data: { ...config, organizationId: foreignOrg, teamId: foreignTeam, createdById: foreign.id, deviceClockEnabled: true } });
    const state = await getAttendanceAdmin(manager);
    expect(Object.keys(state).sort()).toEqual(['policies', 'teams']);
    expect(state.teams.map((t) => t.id)).toEqual([team]);
    expect(state.policies.map((p) => p.teamId)).toEqual([team]);
    expect(state.policies[0]).not.toHaveProperty('deviceClockEnabled');
    expect((await getAttendanceAdmin(admin)).policies.map((p) => p.teamId).sort()).toEqual([team, otherTeam].sort());
    expect(await getAttendanceAdmin(staff)).toEqual({ teams: [], policies: [] });
    expect(await getAttendanceAdmin({ ...admin, organizationId: foreignOrg })).toEqual({ teams: [], policies: [] });
  });

  it('synthèse équipe distingue absence de prévu et pointage manquant ; republier invalide une validation', async () => {
    let summary = await attendanceWorkspace(manager, team, date, staff.id, { includeOverview: true });
    expect(summary.overview.find((r) => r.userId === staff.id)?.status).toBe('NO_PLAN');
    const draft = await db.teamPlanningDraft.create({ data: { organizationId: org, teamId: team, startDate: date, endDate: date, configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED', createdById: manager.id, publishedById: manager.id, publishedAt: new Date() } });
    const shift = await db.teamShift.create({ data: { organizationId: org, teamId: team, draftId: draft.id, userId: staff.id, date, slotCode: 'DAY', positionCode: 'TEST', startMinute: 540, endMinute: 1020, timeZone: 'Europe/Paris', startsAt: at('08:00'), endsAt: at('16:00'), active: true } });
    summary = await attendanceWorkspace(manager, team, date, staff.id, { includeOverview: true });
    expect(summary.overview.find((r) => r.userId === staff.id)).toMatchObject({ status: 'MISSING', expectedMinutes: 480 });
    await clock('IN', '08:00');
    expect((await attendanceWorkspace(manager, team, date, staff.id, { includeOverview: true })).overview.find((r) => r.userId === staff.id)?.status).toBe('INCOMPLETE');
    await clock('OUT', '16:00');
    const day = await getAttendanceDay(manager, team, staff.id, date);
    await approveAttendanceDay(manager, { teamId: team, userId: staff.id, workDate: date, fingerprint: day.fingerprint, expectedVersion: 0 });
    await db.teamShift.update({ where: { id: shift.id }, data: { endsAt: at('17:00'), endMinute: 1080, version: { increment: 1 } } });
    expect((await getAttendanceDay(staff, team, staff.id, date)).approval?.current).toBe(false);
    await expect(approveAttendanceDay(manager, { teamId: team, userId: staff.id, workDate: date, fingerprint: day.fingerprint, expectedVersion: 1 })).rejects.toMatchObject({ code: 'stale_attendance' });
  });
  it('une nouvelle source de planning invalide la validation même si le total et les bornes sont identiques', async () => {
    const draft = await db.teamPlanningDraft.create({ data: { organizationId: org, teamId: team, startDate: date, endDate: date, configVersion: 1, settingsSnapshot: {}, status: 'PUBLISHED', createdById: manager.id, publishedById: manager.id, publishedAt: at('07:00') } });
    const shift = await db.teamShift.create({ data: { organizationId: org, teamId: team, draftId: draft.id, userId: staff.id, date, slotCode: 'DAY', positionCode: 'FIRST', startMinute: 540, endMinute: 1020, timeZone: 'Europe/Paris', startsAt: at('08:00'), endsAt: at('16:00'), active: true } });
    await clock('IN', '08:00'); await clock('OUT', '16:00');
    const day = await getAttendanceDay(manager, team, staff.id, date);
    await approveAttendanceDay(manager, { teamId: team, userId: staff.id, workDate: date, fingerprint: day.fingerprint, expectedVersion: 0 });
    await db.teamShift.update({ where: { id: shift.id }, data: { positionCode: 'SECOND', version: { increment: 1 } } });
    const revised = await getAttendanceDay(manager, team, staff.id, date);
    expect(revised.expected.expectedMinutes).toBe(day.expected.expectedMinutes);
    expect(revised.expected.plannedStartAt).toEqual(day.expected.plannedStartAt);
    expect(revised.expected.plannedEndAt).toEqual(day.expected.plannedEndAt);
    expect(revised.approval?.current).toBe(false);
  });
  it('refuse la modification rétroactive des règles dès qu’une trace existe', async () => {
    await clock('IN', '08:00');
    await expect(savePolicy(manager, team, 1, { ...config, effectiveFrom: '2026-01-06' }, at('12:00'))).rejects.toMatchObject({ code: 'past_policy' });
    expect(await db.teamAttendancePolicy.count({ where: { teamId: team } })).toBe(1);
  });
  it('workspace ne retourne pas un autre salarié demandé hors portée', async () => {
    const state = await attendanceWorkspace(staff, team, date, other.id);
    expect(state.userId).toBe(staff.id); expect(state.people).toHaveLength(0);
    expect(JSON.stringify(state)).not.toContain(other.email);
  });

  it.each([
    { label: 'désactivé', status: 'DISABLED' as const, deletedAt: null },
    { label: 'archivé', status: 'ACTIVE' as const, deletedAt: at('18:00') },
  ])('le responsable peut traiter la journée corrigée d’un compte $label, uniquement avec une trace historique', async ({ status, deletedAt }) => {
    const displayed = await getCurrentAttendanceClock(staff, team, at('07:00'));
    const day = await getAttendanceDay(staff, team, staff.id, date);
    const correction = await requestAttendanceCorrection(staff, { teamId: team, workDate: date, fingerprint: day.fingerprint, points: points(), reason: 'Journée à corriger avant archivage du compte' });
    await db.user.update({ where: { id: staff.id }, data: { status, deletedAt } });
    try {
      const history = await attendanceWorkspace(manager, team, date, staff.id);
      expect(history.userId).toBe(staff.id);
      expect(history.day?.corrections).toEqual(expect.arrayContaining([expect.objectContaining({ id: correction.id, status: 'PENDING' })]));
      await reviewAttendanceCorrection(manager, { correctionId: correction.id, expectedVersion: 1, fingerprint: history.day!.fingerprint, approve: true });
      expect((await getAttendanceDay(manager, team, staff.id, date)).analysis.workedMilliseconds).toBe(540 * 60000);
      const noTrace = await attendanceWorkspace(manager, team, '2026-01-08', staff.id);
      expect(noTrace.people.map((person) => person.id)).not.toContain(staff.id);
      expect(noTrace.userId).toBe(manager.id);
      await expect(getAttendanceDay(manager, team, staff.id, '2026-01-08')).rejects.toMatchObject({ status: 403 });
      await expect(recordWebAttendance(staff, { teamId: team, kind: 'IN', eventId: 'inactive-clock', snapshotToken: displayed.snapshotToken }, at('18:00'))).rejects.toMatchObject({ status: 403 });
      expect(await db.attendancePunch.count({ where: { organizationId: org, userId: staff.id } })).toBe(0);
    } finally { await db.user.update({ where: { id: staff.id }, data: { status: 'ACTIVE', deletedAt: null } }); }
  });

  it('l’historique d’une équipe archivée reste lisible et sa badgeuse est désactivée', async () => {
    await clock('IN', '08:00'); await clock('OUT', '09:00');
    await db.team.update({ where: { id: team }, data: { active: false } });
    try {
      const state = await attendanceWorkspace(staff, team, date);
      expect(state.day?.raw).toHaveLength(2);
      const clock = await getCurrentAttendanceClock(staff, team, at('10:00'));
      expect(clock.allowedKinds).toEqual([]); expect(clock.disabledReason).toMatch(/archivée/);
    } finally { await db.team.update({ where: { id: team }, data: { active: true } }); }
  });

  it('une journée corrigée sans événement brut reste dans l’historique après changement d’équipe', async () => {
    const day = await getAttendanceDay(staff, team, staff.id, date);
    const correction = await requestAttendanceCorrection(staff, { teamId: team, workDate: date, fingerprint: day.fingerprint, points: points(), reason: 'Journée oubliée, reprise synthétique' });
    await reviewAttendanceCorrection(manager, { correctionId: correction.id, expectedVersion: 1, fingerprint: day.fingerprint, approve: true });
    await db.user.update({ where: { id: staff.id }, data: { primaryTeamId: otherTeam } });
    try {
      const history = await attendanceWorkspace(staff, team, date);
      expect(history.teams.map((entry) => entry.id)).toContain(team);
      expect(history.day?.analysis.workedMilliseconds).toBe(540 * 60000);
      expect(history.day?.raw).toEqual([]);
      expect((await getCurrentAttendanceClock(staff, team, at('18:00'))).allowedKinds).toEqual([]);
    } finally { await db.user.update({ where: { id: staff.id }, data: { primaryTeamId: team } }); }
  });

  it('la page personnelle ne calcule pas la synthèse des collègues par défaut', async () => {
    const personal = await attendanceWorkspace(manager, team, date, staff.id);
    expect(personal.day).not.toBeNull(); expect(personal.overview).toEqual([]);
    const historic = await attendanceWorkspace(manager, team, date, staff.id, { includeOverview: true });
    expect(historic.overview.map((row) => row.userId)).toContain(staff.id);
  });
});
