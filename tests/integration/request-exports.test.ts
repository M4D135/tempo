import { getFeatureConfiguration, updateFeatureConfiguration } from '@/server/services/feature-configuration';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/server/db';
import { decodeInteropCsvValue } from '@/lib/csv';
import { REQUEST_INTERCHANGE_COLUMNS, type RequestInterchangeRecord } from '@/server/domain/request-interchange';
import { readSemicolonCsv } from '../helpers/csv';

const auth = vi.hoisted(() => ({ requireUser: vi.fn() }));
vi.mock('@/server/auth', () => ({ requireUser: auth.requireUser, SESSION_COOKIE: 'test', AuthError: class extends Error {
  constructor(public status: number, message: string) { super(message); }
} }));
import { GET as requests } from '@/app/api/v1/exports/demandes/route';
import { GET as audit } from '@/app/api/v1/exports/audit/route';

const run = `exports-${Date.now()}`;
const invoke = (handler: typeof requests, query = '') => handler(
  new Request(`https://tempo.test/api/v1/exports/${handler === requests ? 'demandes' : 'audit'}${query}`),
  { params: Promise.resolve({}) },
);
async function records(response: Response): Promise<RequestInterchangeRecord[]> {
  expect(response.status).toBe(200);
  const [headers, ...rows] = readSemicolonCsv(await response.text());
  expect(headers).toEqual(REQUEST_INTERCHANGE_COLUMNS);
  return rows.map((row) => Object.fromEntries(headers.map((header, index) => [header, decodeInteropCsvValue(row[index])])) as RequestInterchangeRecord);
}

describe.skipIf(!process.env.DATABASE_URL)('exports des demandes et audit (PostgreSQL, ACL réelles, fixtures isolées)', () => {
  let organizationId = '';
  let foreignOrgId = '';
  let userId = '';
  let colleagueId = '';
  let superAdminId = '';
  let foreignUserId = '';
  let crossYearId = '';
  let afternoonId = '';
  let colleagueRequestId = '';
  const firstName = '=1+1';
  const lastName = "'Équipe; \"test\"\nSynthétique";
  const privateText = 'PRIVE_SYNTHETIQUE_JAMAIS_EXPORTE';

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: run, slug: run } })).id;
    foreignOrgId = (await db.organization.create({ data: { name: `${run}-foreign`, slug: `${run}-foreign` } })).id;
    userId = (await db.user.create({ data: { organizationId, email: `${run}@example.invalid`, firstName, lastName,
      timezone: 'Pacific/Kiritimati' } })).id;
    colleagueId = (await db.user.create({ data: { organizationId, email: `${run}-colleague@example.invalid`, firstName: 'Collègue', lastName: 'Synthétique' } })).id;
    superAdminId = (await db.user.create({ data: { organizationId, email: `${run}-admin@example.invalid`, firstName: 'Admin', lastName: 'Synthétique', isSuperAdmin: true } })).id;
    foreignUserId = (await db.user.create({ data: { organizationId: foreignOrgId, email: `${run}-foreign@example.invalid`, firstName: 'Étranger', lastName: 'Synthétique' } })).id;
    const leaveTypeId = (await db.leaveType.create({ data: { organizationId, code: '+CP', label: 'Congé synthétique', requiresBalance: false } })).id;
    const foreignTypeId = (await db.leaveType.create({ data: { organizationId: foreignOrgId, code: 'FOREIGN', label: 'Étranger', requiresBalance: false } })).id;
    const base = { organizationId, userId, leaveTypeId, startDate: '2031-03-30', endDate: '2031-03-30',
      privateReason: privateText, handoverNote: 'RELAIS_SYNTHETIQUE_PRIVE', publicComment: 'COMMENTAIRE_PERSONNEL_SYNTHETIQUE', chargedQuantity: 0.5 };
    crossYearId = (await db.leaveRequest.create({ data: { ...base, startDate: '2030-12-31', endDate: '2031-01-02',
      startPart: 'AFTERNOON', endPart: 'MORNING', status: 'SHORTEN_PENDING', chargedQuantity: 1.5, version: 7,
      submittedAt: new Date('2030-12-01T23:30:00Z'), updatedAt: new Date('2030-12-02T23:30:00Z') } })).id;
    afternoonId = (await db.leaveRequest.create({ data: { ...base, startPart: 'AFTERNOON', endPart: 'AFTERNOON' } })).id;
    colleagueRequestId = (await db.leaveRequest.create({ data: { ...base, userId: colleagueId, status: 'APPROVED' } })).id;
    await db.leaveRequest.create({ data: { ...base, organizationId: foreignOrgId, userId: foreignUserId, leaveTypeId: foreignTypeId } });
    // T4 refuse désormais ces relations dès l’écriture. La fixture conserve
    // cette preuve, sans désactiver les contraintes pour fabriquer une fuite.
    for (const data of [{ ...base, userId: foreignUserId }, { ...base, leaveTypeId: foreignTypeId }]) {
      await expect(db.leaveRequest.create({ data })).rejects.toThrow('référence extérieure à l’organisation');
    }
    await db.auditEvent.createMany({ data: [
      { organizationId, actorId: userId, action: 'fixture.midnight', subjectType: 'test', createdAt: new Date('2031-03-30T00:00:00.000Z') },
      { organizationId, actorId: userId, action: 'fixture.last-ms', subjectType: 'test', createdAt: new Date('2031-03-30T23:59:59.999Z') },
      { organizationId, actorId: userId, action: 'fixture.before', subjectType: 'test', createdAt: new Date('2031-03-29T23:59:59.999Z') },
      { organizationId: foreignOrgId, actorId: foreignUserId, action: 'fixture.foreign', subjectType: 'test', createdAt: new Date('2031-03-30T12:00:00.000Z') },
    ] });
  });
  beforeEach(() => {
    auth.requireUser.mockReset();
    auth.requireUser.mockResolvedValue({ id: userId, organizationId, timezone: 'Pacific/Kiritimati' });
  });
  afterAll(async () => {
    if (!organizationId) return;
    const organizations = [organizationId, foreignOrgId].filter(Boolean);
    await db.auditEvent.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.leaveRequest.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.leaveType.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.user.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.organization.deleteMany({ where: { id: { in: organizations } } });
  });

  it('préserve le format personnel habituel par défaut et son commentaire public', async () => {
    const response = await invoke(requests);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Disposition')).toContain('tempo-demandes-personnelles.csv');
    const [headers, ...rows] = readSemicolonCsv(await response.text());
    expect(headers).toEqual(['Email', 'Collaborateur', 'Type', 'Début', 'Fin', 'Jours décomptés', 'État', 'Soumise le', 'Commentaire']);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row[8] === 'COMMENTAIRE_PERSONNEL_SYNTHETIQUE')).toBe(true);
    // Constat L14 : « Soumise le » est la date civile du fuseau de la personne.
    expect(rows.find((row) => row[3] === '2030-12-31')?.[7]).toBe('2030-12-02');
    expect(rows.flat().join()).not.toContain(privateText);
  });

  it('exporte ses seules demandes, sans motif, commentaire ni note de relais, avec décodage exact', async () => {
    const response = await invoke(requests, '?format=interop-v1&userId=' + foreignUserId);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const text = await response.clone().text();
    expect(text).not.toContain(privateText);
    expect(text).not.toContain('COMMENTAIRE_PERSONNEL_SYNTHETIQUE');
    expect(text).not.toContain('RELAIS_SYNTHETIQUE_PRIVE');
    const exported = await records(response);
    expect(exported.map((row) => row.request_id).sort()).toEqual([crossYearId, afternoonId].sort());
    expect(exported.every((row) => row.user_id === userId)).toBe(true);
    expect(exported[0]).toMatchObject({ user_first_name: firstName, user_last_name: lastName, leave_type_code: '+CP' });
    const encoded = readSemicolonCsv(text)[1];
    expect(encoded[4]).toBe("'=1+1");
    expect(encoded[6]).toBe("'+CP");
  });

  it('conserve les demi-journées, les dates civiles interannuelles et les instants UTC', async () => {
    const exported = await records(await invoke(requests, '?format=interop-v1'));
    expect(exported.find((row) => row.request_id === crossYearId)).toMatchObject({ format_version: 'tempo.requests.v1',
      start_date: '2030-12-31', end_date: '2031-01-02', start_part: 'AFTERNOON', end_part: 'MORNING',
      charged_days: '1.5', status: 'SHORTEN_PENDING', request_version: '7',
      submitted_at_utc: '2030-12-01T23:30:00.000Z', updated_at_utc: '2030-12-02T23:30:00.000Z' });
    expect(exported.find((row) => row.request_id === afternoonId)).toMatchObject({
      start_date: '2031-03-30', end_date: '2031-03-30', start_part: 'AFTERNOON', end_part: 'AFTERNOON',
      charged_days: '0.5', status: 'DRAFT', submitted_at_utc: '' });
  });

  it('bloque les exports métier désactivés mais conserve l’export d’audit autorisé', async () => {
    const actor = { id: superAdminId, organizationId };
    auth.requireUser.mockResolvedValue(actor);
    const current = await getFeatureConfiguration(actor);
    await updateFeatureConfiguration(actor, { expectedVersion: current.version, changes: { exports: false } });
    try {
      expect((await invoke(requests, '?scope=org')).status).toBe(403);
      expect((await invoke(audit)).status).toBe(200);
    } finally {
      const latest = await getFeatureConfiguration(actor);
      await updateFeatureConfiguration(actor, { expectedVersion: latest.version, changes: { exports: null } });
    }
  });

  it('refuse à un employé le périmètre organisation et le journal via les vraies ACL', async () => {
    expect((await invoke(requests, '?scope=org&format=interop-v1')).status).toBe(403);
    expect((await invoke(audit)).status).toBe(403);
  });

  it('borne aussi le superadministrateur à son tenant et aux relations du tenant', async () => {
    auth.requireUser.mockResolvedValue({ id: superAdminId, organizationId });
    const exported = await records(await invoke(requests, '?scope=org&format=interop-v1&organizationId=' + foreignOrgId));
    expect(exported.map((row) => row.request_id).sort()).toEqual([crossYearId, afternoonId, colleagueRequestId].sort());
    const legacy = await invoke(requests, '?scope=org');
    expect(readSemicolonCsv(await legacy.text()).slice(1).every((row) => row[8] === '')).toBe(true);
  });

  it('filtre par chevauchement avec des bornes inclusives, conserve le filtre année et laisse un en-tête si vide', async () => {
    expect((await records(await invoke(requests, '?format=interop-v1&du=2031-03-30&au=2031-03-30'))).map((row) => row.request_id)).toEqual([afternoonId]);
    expect((await records(await invoke(requests, '?format=interop-v1&annee=2030'))).map((row) => row.request_id)).toEqual([crossYearId]);
    // Constat L14 : une demande à cheval sort aussi sur l'année et la période qu'elle touche.
    expect((await records(await invoke(requests, '?format=interop-v1&annee=2031'))).map((row) => row.request_id).sort()).toEqual([crossYearId, afternoonId].sort());
    expect((await records(await invoke(requests, '?format=interop-v1&du=2031-01-02&au=2031-01-05'))).map((row) => row.request_id)).toEqual([crossYearId]);
    expect(await records(await invoke(requests, '?format=interop-v1&du=2031-01-03&au=2031-03-29'))).toEqual([]);
  });

  it('refuse une période inversée ou une date civile inexistante', async () => {
    expect((await invoke(requests, '?du=2031-04-02&au=2031-04-01')).status).toBe(400);
    expect((await invoke(audit, '?du=2031-02-29')).status).toBe(403);
    auth.requireUser.mockResolvedValue({ id: superAdminId, organizationId });
    expect((await invoke(audit, '?du=2031-02-29')).status).toBe(400);
  });

  it('filtre le journal par journées UTC complètes et tenant, puis journalise l’export', async () => {
    auth.requireUser.mockResolvedValue({ id: superAdminId, organizationId });
    const beforeCount = await db.auditEvent.count({ where: { organizationId, actorId: superAdminId, action: 'export.audit' } });
    const response = await invoke(audit, '?du=2031-03-30&au=2031-03-30');
    expect(response.status).toBe(200);
    const rows = readSemicolonCsv(await response.text()).slice(1);
    expect(rows.map((row) => row[2])).toEqual(['fixture.last-ms', 'fixture.midnight']);
    expect(rows.every((row) => row[1] === `${run}@example.invalid`)).toBe(true);
    expect(await db.auditEvent.count({ where: { organizationId, actorId: superAdminId, action: 'export.audit' } })).toBe(beforeCount + 1);
  });
});
