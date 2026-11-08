import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { db } from '@/server/db';
import { getFeatureConfiguration, updateFeatureConfiguration } from '@/server/services/feature-configuration';
import { readSemicolonCsv } from '../helpers/csv';

const auth = vi.hoisted(() => ({ requireUser: vi.fn() }));
vi.mock('@/server/auth', () => ({ requireUser: auth.requireUser, SESSION_COOKIE: 'test', AuthError: class extends Error {
  constructor(public status: number, message: string) { super(message); }
} }));
import { GET as exportAttendance } from '@/app/api/v1/exports/pointage/route';
import { GET as exportOwnAttendance } from '@/app/api/v1/me/attendance-statement/route';

// Constat R2 (lot 16, rapport H §8) : export CSV audité du décompte de pointage.
const run = `attendance-export-${randomUUID()}`;
const at = (time: string, day: string) => new Date(`${day}T${time}:00Z`);
const HEADERS = ['Email', 'Personne', 'Date', 'Minutes pointées', 'Minutes de pause', 'Minutes prévues', 'État de la journée', 'Correction appliquée', 'Validation', 'Repères'];
const OWN_HEADERS = ['Équipe', 'Date', 'Minutes pointées', 'Minutes de pause', 'Minutes prévues', 'État de la journée', 'Correction appliquée', 'Validation', 'Repères'];

describe.skipIf(!process.env.DATABASE_URL)('export du décompte de pointage (PostgreSQL, ACL réelles, fixtures isolées)', () => {
  let org = ''; let foreignOrg = ''; let team = ''; let otherTeam = ''; let foreignTeam = '';
  let policyId = ''; let otherPolicyId = ''; let foreignPolicyId = '';
  const ids = { manager: '', staff: '', colleague: '', outsider: '', admin: '', foreign: '' };
  const invoke = (query: Record<string, string>) => exportAttendance(new Request(`https://tempo.test/api/v1/exports/pointage?${new URLSearchParams(query)}`), { params: Promise.resolve({}) });
  const invokeOwn = (query: Record<string, string>) => exportOwnAttendance(new Request(`https://tempo.test/api/v1/me/attendance-statement?${new URLSearchParams(query)}`), { params: Promise.resolve({}) });
  const as = (id: string, organizationId = org) => auth.requireUser.mockResolvedValue({ id, organizationId, timezone: 'UTC' });
  async function person(name: string, extra: { organizationId?: string; firstName?: string; primaryTeamId?: string } = {}) {
    return (await db.user.create({ data: { organizationId: extra.organizationId ?? org, email: `${run}-${name}@example.invalid`, firstName: extra.firstName ?? name, lastName: 'Synthétique', primaryTeamId: extra.primaryTeamId } })).id;
  }
  async function punches(userId: string, day: string, events: Array<[string, string]>, target = { organizationId: org, teamId: team, policyId }) {
    for (const [kind, time] of events) {
      await db.attendancePunch.create({ data: { ...target, userId, kind: kind as 'IN', occurredAt: at(time, day), recordedAt: at(time, day), workDate: day,
        timeZone: 'UTC', source: 'WEB', sourceKey: randomUUID(), payloadHash: 'synthetic-only' } });
    }
  }
  beforeAll(async () => {
    org = (await db.organization.create({ data: { name: run, slug: run } })).id;
    foreignOrg = (await db.organization.create({ data: { name: `${run}-foreign`, slug: `${run}-foreign` } })).id;
    ids.manager = await person('responsable'); ids.admin = await person('admin');
    await db.user.update({ where: { id: ids.admin }, data: { isSuperAdmin: true } });
    await db.userPermissionOverride.createMany({ data: [{ userId: ids.manager, permission: 'coverage.rule.manage.assigned', effect: 'ALLOW' }, { userId: ids.manager, permission: 'team.manage', effect: 'DENY' }] });
    team = (await db.team.create({ data: { organizationId: org, name: 'Équipe exportée', managerId: ids.manager } })).id;
    otherTeam = (await db.team.create({ data: { organizationId: org, name: 'ÉQUIPE_NON_GÉRÉE' } })).id;
    foreignTeam = (await db.team.create({ data: { organizationId: foreignOrg, name: 'Équipe étrangère' } })).id;
    // Un nom qui ressemble à une formule ne doit jamais s'exécuter dans un tableur.
    ids.staff = await person('lea', { firstName: '=SOMME(1;2)', primaryTeamId: team });
    ids.colleague = await person('hugo', { firstName: 'Hugo', primaryTeamId: team });
    ids.outsider = await person('hors-equipe', { firstName: 'HORS_EQUIPE', primaryTeamId: otherTeam });
    ids.foreign = await person('etranger', { organizationId: foreignOrg, firstName: 'ETRANGER' });
    policyId = (await db.teamAttendancePolicy.create({ data: { organizationId: org, teamId: team, createdById: ids.manager, effectiveFrom: '2019-01-01', timeZone: 'UTC', attendanceEnabled: true, webClockEnabled: true, attendanceToleranceMinutes: 10 } })).id;
    otherPolicyId = (await db.teamAttendancePolicy.create({ data: { organizationId: org, teamId: otherTeam, createdById: ids.manager, effectiveFrom: '2019-01-01', timeZone: 'UTC', attendanceEnabled: true, webClockEnabled: true } })).id;
    foreignPolicyId = (await db.teamAttendancePolicy.create({ data: { organizationId: foreignOrg, teamId: foreignTeam, createdById: ids.foreign, effectiveFrom: '2019-01-01', timeZone: 'UTC', attendanceEnabled: true, webClockEnabled: true } })).id;
    // Lundi 6 janvier 2020 : fin à 23 h ; mardi 7 : reprise à 8 h (repos de 9 h).
    await punches(ids.staff, '2020-01-06', [['IN', '14:00'], ['BREAK_START', '18:00'], ['BREAK_END', '18:30'], ['OUT', '23:00']]);
    await punches(ids.staff, '2020-01-07', [['IN', '08:00'], ['BREAK_START', '12:00'], ['BREAK_END', '12:30'], ['OUT', '16:30']]);
    // Mercredi 8 : onze heures sans pause, puis une correction en attente au motif confidentiel.
    await punches(ids.colleague, '2020-01-08', [['IN', '06:00'], ['OUT', '17:00']]);
    await db.attendanceCorrection.create({ data: { organizationId: org, teamId: team, userId: ids.colleague, requestedById: ids.colleague, workDate: '2020-01-08', timeZone: 'UTC',
      reason: 'MOTIF_CORRECTION_CONFIDENTIEL', sourceFingerprint: 'fixture', proposedPunches: { points: [], sourcePunchIds: [] } } });
    const typeId = (await db.leaveType.create({ data: { organizationId: org, code: 'PRIV', label: 'TYPE_CONFIDENTIEL', requiresBalance: false } })).id;
    await db.leaveRequest.create({ data: { organizationId: org, userId: ids.staff, leaveTypeId: typeId, startDate: '2020-01-09', endDate: '2020-01-09', chargedQuantity: 1,
      status: 'APPROVED', privateReason: 'MOTIF_ABSENCE_CONFIDENTIEL' } });
    await punches(ids.outsider, '2020-01-07', [['IN', '08:00'], ['OUT', '09:00']], { organizationId: org, teamId: otherTeam, policyId: otherPolicyId });
    await punches(ids.foreign, '2020-01-07', [['IN', '08:00'], ['OUT', '09:00']], { organizationId: foreignOrg, teamId: foreignTeam, policyId: foreignPolicyId });
  });
  beforeEach(() => { auth.requireUser.mockReset(); as(ids.manager); });
  afterAll(async () => {
    const where = { organizationId: { in: [org, foreignOrg] } };
    await db.auditEvent.deleteMany({ where }); await db.attendanceCorrection.deleteMany({ where }); await db.attendancePunch.deleteMany({ where });
    await db.leaveRequest.deleteMany({ where }); await db.leaveType.deleteMany({ where }); await db.teamAttendancePolicy.deleteMany({ where });
    await db.userPermissionOverride.deleteMany({ where: { user: where } });
    await db.user.updateMany({ where, data: { primaryTeamId: null } }); await db.team.deleteMany({ where }); await db.user.deleteMany({ where });
    await db.organization.deleteMany({ where: { id: { in: [org, foreignOrg] } } });
  });

  it('exporte le décompte par personne et par jour, borné à l’équipe gérée et à l’organisation', async () => {
    const response = await invoke({ teamId: team, from: '2020-01-06', to: '2020-01-12', organizationId: foreignOrg });
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Content-Disposition')).toContain('tempo-pointage-2020-01-06-2020-01-12.csv');
    // BOM UTF-8 pour Excel, comme les autres exports (le décodage de text() le retire).
    expect([...new Uint8Array(await response.clone().arrayBuffer()).slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = await response.text();
    expect(text).not.toMatch(/HORS_EQUIPE|ETRANGER|CONFIDENTIEL|privateReason/);
    const [headers, ...rows] = readSemicolonCsv(text);
    expect(headers).toEqual(HEADERS);
    const byDay = Object.fromEntries(rows.map((row) => [`${row[0].split('-').at(-1)} ${row[2]}`, row]));
    expect(Object.keys(byDay).sort()).toEqual(['hugo@example.invalid 2020-01-08', 'lea@example.invalid 2020-01-06', 'lea@example.invalid 2020-01-07']);
    expect(byDay['lea@example.invalid 2020-01-07']).toEqual([`${run}-lea@example.invalid`, "'=SOMME(1;2) Synthétique", '2020-01-07', '480', '30', '', 'Complète', 'Non', 'Non validée',
      'Repos de moins de 11 h avant la reprise']);
    expect(byDay['lea@example.invalid 2020-01-06']).toEqual([`${run}-lea@example.invalid`, "'=SOMME(1;2) Synthétique", '2020-01-06', '510', '30', '', 'Complète', 'Non', 'Non validée', '']);
    expect(byDay['hugo@example.invalid 2020-01-08'].slice(3)).toEqual(['660', '0', '', 'Complète', 'Non', 'Correction en attente',
      'Journée de plus de 10 h | 6 h de travail sans pause de 20 min']);
  });

  it('mesure les repères avec la veille hors période, sans exporter cette veille (relecture)', async () => {
    const response = await invoke({ teamId: team, from: '2020-01-07', to: '2020-01-07' });
    expect(response.status).toBe(200);
    const [, ...rows] = readSemicolonCsv(await response.text());
    expect(rows.map((row) => [row[2], row[9]])).toEqual([['2020-01-07', 'Repos de moins de 11 h avant la reprise']]);
  });

  it('signale une correction approuvée sans date de décision au lieu d’échouer (relecture)', async () => {
    // Ancienne donnée : statut APPROVED sans reviewedAt, que la file traite déjà en « Sources à vérifier ».
    await punches(ids.colleague, '2020-01-15', [['IN', '08:00'], ['OUT', '12:00']]);
    await db.attendanceCorrection.create({ data: { organizationId: org, teamId: team, userId: ids.colleague, requestedById: ids.colleague, workDate: '2020-01-15', timeZone: 'UTC',
      status: 'APPROVED', reason: 'MOTIF_CORRECTION_CONFIDENTIEL', sourceFingerprint: 'fixture', proposedPunches: { points: [], sourcePunchIds: [] } } });
    const response = await invoke({ teamId: team, from: '2020-01-13', to: '2020-01-19' });
    expect(response.status).toBe(200);
    const [, ...rows] = readSemicolonCsv(await response.text());
    expect(rows.map((row) => row.slice(2))).toEqual([['2020-01-15', '', '', '', 'Sources à vérifier', 'Non', 'Non validée', '']]);
  });

  it('refuse sans responsabilité sur l’équipe, hors organisation ou quand les exports sont fermés', async () => {
    const query = { teamId: team, from: '2020-01-06', to: '2020-01-12' };
    const audited = () => db.auditEvent.count({ where: { organizationId: { in: [org, foreignOrg] }, action: 'export.attendance' } });
    const before = await audited();
    as(ids.staff); expect((await invoke(query)).status).toBe(403);
    as(ids.manager); expect((await invoke({ ...query, teamId: otherTeam })).status).toBe(403);
    as(ids.admin); expect((await invoke({ ...query, teamId: foreignTeam })).status).toBe(403);
    as(ids.admin, foreignOrg); expect((await invoke({ ...query, teamId: foreignTeam })).status).toBe(403);
    as(ids.manager);
    await db.userPermissionOverride.update({ where: { userId_permission: { userId: ids.manager, permission: 'coverage.rule.manage.assigned' } }, data: { effect: 'DENY' } });
    try { expect((await invoke(query)).status).toBe(403); }
    finally { await db.userPermissionOverride.update({ where: { userId_permission: { userId: ids.manager, permission: 'coverage.rule.manage.assigned' } }, data: { effect: 'ALLOW' } }); }
    const admin = { id: ids.admin, organizationId: org };
    const current = await getFeatureConfiguration(admin);
    await updateFeatureConfiguration(admin, { expectedVersion: current.version, changes: { exports: false } });
    try {
      const refused = await invoke(query);
      expect(refused.status).toBe(403);
      expect((await refused.json()).code).toBe('feature_disabled');
    } finally {
      const latest = await getFeatureConfiguration(admin);
      await updateFeatureConfiguration(admin, { expectedVersion: latest.version, changes: { exports: null } });
    }
    // Relecture : la vérification des journées fermée pour l'équipe ferme aussi son décompte.
    const teamState = await getFeatureConfiguration(admin, { teamId: team });
    await updateFeatureConfiguration(admin, { teamId: team, expectedVersion: teamState.version, expectedOrganizationVersion: teamState.organizationVersion, changes: { attendance_review: false } });
    try {
      const refused = await invoke(query);
      expect(refused.status).toBe(403);
      expect((await refused.json()).code).toBe('feature_disabled');
    } finally {
      const latest = await getFeatureConfiguration(admin, { teamId: team });
      await updateFeatureConfiguration(admin, { teamId: team, expectedVersion: latest.version, expectedOrganizationVersion: latest.organizationVersion, changes: { attendance_review: null } });
    }
    expect(await audited()).toBe(before);
  });

  it('refuse une période invalide en disant quoi corriger, sans fichier partiel', async () => {
    for (const query of [{ teamId: team, from: '2020-01-01', to: '2020-02-15' } as Record<string, string>, { teamId: team, from: '2020-01-12', to: '2020-01-06' }, { teamId: team, from: 'hier', to: '2020-01-06' }, { from: '2020-01-06', to: '2020-01-12' }]) {
      const response = await invoke(query);
      expect(response.status).toBe(400);
      expect((await response.json()).detail).toMatch(/Choisissez/);
    }
  });

  it('journalise chaque export sans nom, e-mail ni contenu du décompte', async () => {
    await db.auditEvent.deleteMany({ where: { organizationId: org, action: 'export.attendance' } });
    expect((await invoke({ teamId: team, from: '2020-01-06', to: '2020-01-12' })).status).toBe(200);
    const events = await db.auditEvent.findMany({ where: { organizationId: org, action: 'export.attendance' } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorId: ids.manager, subjectType: 'export', data: { teamId: team, from: '2020-01-06', to: '2020-01-12', count: 3 } });
    expect(JSON.stringify(events[0].data)).not.toMatch(/example\.invalid|SOMME|Synthétique|Repos/);
  });

  // Rapport H §8 : « export CSV audité du décompte (soi-même, responsable) ».
  // Relecture croisée de la vague 3 (défaut 4) : le périmètre « soi-même ».
  it('soi-même : la personne exporte son propre décompte, toutes équipes, sans identifiant reçu du client', async () => {
    await punches(ids.staff, '2020-01-08', [['IN', '08:00'], ['OUT', '09:00']], { organizationId: org, teamId: otherTeam, policyId: otherPolicyId });
    as(ids.staff);
    // Les identifiants glissés dans la requête sont ignorés : seule la session compte.
    const response = await invokeOwn({ from: '2020-01-06', to: '2020-01-12', userId: ids.colleague, teamId: team, organizationId: foreignOrg });
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Content-Disposition')).toContain('tempo-mon-pointage-2020-01-06-2020-01-12.csv');
    const text = await response.text();
    expect(text).not.toMatch(/example\.invalid|Hugo|HORS_EQUIPE|ETRANGER|CONFIDENTIEL|SOMME/);
    const [headers, ...rows] = readSemicolonCsv(text);
    expect(headers).toEqual(OWN_HEADERS);
    // Mêmes durées et repères que le décompte de l'équipe pour les mêmes journées.
    expect(rows).toEqual([
      ['Équipe exportée', '2020-01-06', '510', '30', '', 'Complète', 'Non', 'Non validée', ''],
      ['Équipe exportée', '2020-01-07', '480', '30', '', 'Complète', 'Non', 'Non validée', 'Repos de moins de 11 h avant la reprise'],
      ['ÉQUIPE_NON_GÉRÉE', '2020-01-08', '60', '0', '', 'Complète', 'Non', 'Non validée', ''],
    ]);
  });

  it('soi-même : jamais les journées d’une autre personne ni d’une autre organisation', async () => {
    as(ids.colleague);
    const [, ...rows] = readSemicolonCsv(await (await invokeOwn({ from: '2020-01-06', to: '2020-01-12', userId: ids.staff })).text());
    expect(rows.map((row) => [row[0], row[1], row[7]])).toEqual([['Équipe exportée', '2020-01-08', 'Correction en attente']]);
    as(ids.foreign, foreignOrg);
    const [, ...foreignRows] = readSemicolonCsv(await (await invokeOwn({ from: '2020-01-06', to: '2020-01-12' })).text());
    expect(foreignRows.map((row) => [row[0], row[1]])).toEqual([['Équipe étrangère', '2020-01-07']]);
    as(ids.manager);
    const response = await invokeOwn({ from: '2020-01-06', to: '2020-01-12' });
    expect(response.status).toBe(200);
    expect(readSemicolonCsv(await response.text())).toEqual([OWN_HEADERS]);
  });

  it('soi-même : journalisé comme les autres exports, sans nom ni contenu', async () => {
    await db.auditEvent.deleteMany({ where: { organizationId: org, action: 'export.attendance' } });
    as(ids.staff);
    expect((await invokeOwn({ from: '2020-01-06', to: '2020-01-12' })).status).toBe(200);
    const events = await db.auditEvent.findMany({ where: { organizationId: org, action: 'export.attendance' } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorId: ids.staff, subjectType: 'export', data: { scope: 'self', from: '2020-01-06', to: '2020-01-12', count: 3 } });
    expect(JSON.stringify(events[0].data)).not.toMatch(/example\.invalid|SOMME|Synthétique|Repos/);
  });

  it('soi-même : refuse une période invalide ou des exports fermés, sans trace ni fichier', async () => {
    as(ids.staff);
    const audited = () => db.auditEvent.count({ where: { organizationId: org, action: 'export.attendance' } });
    const before = await audited();
    for (const query of [{ from: '2020-01-01', to: '2020-02-15' }, { from: '2020-01-12', to: '2020-01-06' }, { from: 'hier', to: '2020-01-06' }, {}] as Array<Record<string, string>>) {
      const response = await invokeOwn(query);
      expect(response.status).toBe(400);
      expect((await response.json()).detail).toMatch(/Choisissez/);
    }
    const admin = { id: ids.admin, organizationId: org };
    const current = await getFeatureConfiguration(admin);
    await updateFeatureConfiguration(admin, { expectedVersion: current.version, changes: { exports: false } });
    try {
      const refused = await invokeOwn({ from: '2020-01-06', to: '2020-01-12' });
      expect(refused.status).toBe(403);
      expect((await refused.json()).code).toBe('feature_disabled');
    } finally {
      const latest = await getFeatureConfiguration(admin);
      await updateFeatureConfiguration(admin, { expectedVersion: latest.version, changes: { exports: null } });
    }
    expect(await audited()).toBe(before);
  });
});
