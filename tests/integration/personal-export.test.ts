import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/server/db';
import { __resetRateLimitForTests } from '@/lib/rate-limit';

// Constat R3 (rapport B §10) : export consolidé de ses propres données
// (demandes, soldes, pointages, corrections), jamais celles d'autrui.

const auth = vi.hoisted(() => ({ requireUser: vi.fn() }));
vi.mock('@/server/auth', () => ({ requireUser: auth.requireUser, SESSION_COOKIE: 'test', AuthError: class extends Error {
  constructor(public status: number, message: string) { super(message); }
} }));
import { GET as exportMine } from '@/app/api/v1/me/export/route';

const run = `export-perso-${randomUUID().slice(0, 8)}`;
const invoke = (query = '') => exportMine(
  new Request(`https://tempo.test/api/v1/me/export${query}`),
  { params: Promise.resolve({}) },
);

interface Fixture { orgId: string; userId: string; adminId: string; marker: string; email: string }

async function seedOrganization(key: string): Promise<{ orgId: string; adminId: string; teamId: string; policyId: string; leaveTypeId: string }> {
  const orgId = (await db.organization.create({ data: { name: `${run}-${key}`, slug: `${run}-${key}` } })).id;
  const adminId = (await db.user.create({ data: { organizationId: orgId, email: `${run}-${key}-admin@example.invalid`, firstName: 'Admin', lastName: `Valideur ${key}`, role: 'ADMIN' } })).id;
  const teamId = (await db.team.create({ data: { organizationId: orgId, name: `Équipe ${key}` } })).id;
  const policyId = (await db.teamAttendancePolicy.create({ data: { organizationId: orgId, teamId, createdById: adminId, effectiveFrom: '2030-01-01', timeZone: 'Europe/Paris', attendanceEnabled: true, webClockEnabled: true } })).id;
  const leaveTypeId = (await db.leaveType.create({ data: { organizationId: orgId, code: 'CP', label: `Congés ${key}` } })).id;
  return { orgId, adminId, teamId, policyId, leaveTypeId };
}

async function seedPerson(org: Awaited<ReturnType<typeof seedOrganization>>, key: string): Promise<Fixture> {
  const marker = `${run}-${key}`.toUpperCase();
  const email = `${run}-${key}@example.invalid`;
  const { orgId, adminId, teamId, policyId, leaveTypeId } = org;
  const userId = (await db.user.create({ data: { organizationId: orgId, email, firstName: key, lastName: 'Synthétique', primaryTeamId: teamId, managerId: adminId } })).id;
  const requestId = (await db.leaveRequest.create({ data: {
    organizationId: orgId, userId, leaveTypeId, startDate: '2031-03-04', endDate: '2031-03-05', chargedQuantity: 2, status: 'APPROVED',
    privateReason: `${marker}-MOTIF`, publicComment: `${marker}-COMMENTAIRE`, handoverNote: `${marker}-RELAIS`,
    submittedAt: new Date('2031-02-01T09:00:00.000Z'), decidedAt: new Date('2031-02-02T09:00:00.000Z'),
  } })).id;
  await db.approvalStep.create({ data: { leaveRequestId: requestId, sequence: 1, approverUserId: adminId, requestVersion: 1, status: 'APPROVED', comment: `${marker}-AVIS`, actedAt: new Date('2031-02-02T09:00:00.000Z') } });
  await db.leaveRequestEvent.create({ data: { requestId, type: 'approved', actorId: adminId, data: { comment: `${marker}-EVENEMENT` } } });
  const accountId = (await db.leaveBalanceAccount.create({ data: { userId, leaveTypeId, periodStart: '2031-01-01', periodEnd: '2031-12-31' } })).id;
  await db.leaveBalanceTransaction.createMany({ data: [
    { accountId, type: 'ALLOCATION', quantity: 25, effectiveDate: '2031-01-01', reason: `${marker}-DOTATION`, createdById: adminId, createdAt: new Date('2031-01-01T00:00:00.000Z') },
    { accountId, requestId, type: 'CONSUMPTION', quantity: -2, effectiveDate: '2031-03-04', createdAt: new Date('2031-02-02T09:00:00.000Z') },
  ] });
  await db.balanceAdjustmentRequest.create({ data: {
    organizationId: orgId, requesterId: userId, leaveTypeId, effectiveDate: '2031-02-10', quantity: 1, reason: `${marker}-AJUSTEMENT`,
    approverUserId: adminId, clientRequestId: randomUUID(), status: 'REJECTED', decidedById: adminId, decisionComment: `${marker}-REFUS`,
    decidedAt: new Date('2031-02-11T09:00:00.000Z'),
  } });
  const punch = (kind: 'IN' | 'OUT', at: string) => ({ organizationId: orgId, teamId, userId, kind, occurredAt: new Date(at), recordedAt: new Date(at),
    workDate: '2031-03-03', timeZone: 'Europe/Paris', source: 'WEB' as const, sourceKey: randomUUID(), payloadHash: 'synthetic-only', policyId });
  await db.attendancePunch.createMany({ data: [punch('IN', '2031-03-03T07:00:00.000Z'), punch('OUT', '2031-03-03T16:00:00.000Z')] });
  await db.attendanceCorrection.create({ data: {
    organizationId: orgId, teamId, userId, workDate: '2031-03-03', timeZone: 'Europe/Paris', reason: `${marker}-CORRECTION`,
    proposedPunches: { points: [{ kind: 'OUT', at: Date.parse('2031-03-03T16:30:00.000Z') }], sourcePunchIds: [] },
    requestedById: userId, status: 'APPROVED', reviewedById: adminId, reviewComment: `${marker}-EXAMEN`, reviewedAt: new Date('2031-03-04T08:00:00.000Z'),
    sourceFingerprint: 'synthetic-only',
  } });
  await db.attendanceDayApproval.create({ data: { organizationId: orgId, teamId, userId, workDate: '2031-03-03', sourceFingerprint: 'synthetic-only',
    approvedMilliseconds: BigInt(9 * 3_600_000), approvedById: adminId } });
  return { orgId, userId, adminId, marker, email };
}

describe.skipIf(!process.env.DATABASE_URL)('export personnel consolidé (PostgreSQL, deux organisations)', () => {
  const orgIds: string[] = [];
  let me: Fixture;
  let colleague: Fixture;
  let foreign: Fixture;
  const asUser = (person: Fixture) => auth.requireUser.mockResolvedValue({ id: person.userId, organizationId: person.orgId, timezone: 'Europe/Paris' });
  const exportsOf = (person: Fixture) => db.auditEvent.findMany({ where: { organizationId: person.orgId, actorId: person.userId, action: 'export.personal' } });

  beforeAll(async () => {
    const home = await seedOrganization('maison');
    const away = await seedOrganization('ailleurs');
    orgIds.push(home.orgId, away.orgId);
    me = await seedPerson(home, 'moi');
    colleague = await seedPerson(home, 'collegue');
    foreign = await seedPerson(away, 'etranger');
  });

  beforeEach(() => {
    __resetRateLimitForTests();
    auth.requireUser.mockReset();
  });

  afterAll(async () => {
    if (orgIds.length === 0) return;
    const where = { organizationId: { in: orgIds } };
    await db.auditEvent.deleteMany({ where });
    await db.attendanceDayApproval.deleteMany({ where });
    await db.attendanceCorrection.deleteMany({ where });
    await db.attendancePunch.deleteMany({ where });
    await db.teamAttendancePolicy.deleteMany({ where });
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: where } } }));
    await db.leaveBalanceAccount.deleteMany({ where: { user: where } });
    await db.balanceAdjustmentRequest.deleteMany({ where });
    await db.leaveRequest.deleteMany({ where });
    await db.leaveType.deleteMany({ where });
    await db.user.updateMany({ where, data: { primaryTeamId: null, managerId: null } });
    await db.team.deleteMany({ where });
    await db.user.deleteMany({ where });
    await db.organization.deleteMany({ where: { id: { in: orgIds } } });
  });

  it('rend un fichier JSON téléchargeable, non mis en cache, avec ses seules données', async () => {
    asUser(me);
    // Un identifiant fourni par le client est ignoré : le titulaire est la session.
    const response = await invoke(`?userId=${foreign.userId}&organizationId=${foreign.orgId}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Content-Disposition')).toMatch(/^attachment; filename="tempo-mes-donnees-\d{4}-\d{2}-\d{2}\.json"$/);
    const text = await response.text();
    const document = JSON.parse(text);

    expect(document.format).toBe('tempo.personal-export.v1');
    expect(document.person).toMatchObject({ id: me.userId, email: me.email, primaryTeam: 'Équipe maison', manager: 'Admin Valideur maison',
      temporaryContract: false });
    expect(document.counts).toEqual({ leaveRequests: 1, balanceAccounts: 1, balanceTransactions: 2, balanceAdjustmentRequests: 1,
      attendancePunches: 2, attendanceCorrections: 1, attendanceDayApprovals: 1, departureOrders: 0, leaveEntitlementCases: 0 });
    for (const suffix of ['MOTIF', 'COMMENTAIRE', 'RELAIS', 'AVIS', 'DOTATION', 'AJUSTEMENT', 'REFUS', 'CORRECTION', 'EXAMEN']) {
      expect(text).toContain(`${me.marker}-${suffix}`);
    }
    // Ni les données d'un collègue, ni celles d'une autre organisation.
    for (const other of [colleague, foreign]) {
      expect(text).not.toContain(other.marker);
      expect(text).not.toContain(other.email);
      expect(text).not.toContain(other.userId);
    }
    // Autrui : un nom quand il explique une décision, jamais son courriel ou son identifiant.
    expect(document.leaveRequests[0].approvalSteps[0]).toMatchObject({ approver: 'Admin Valideur maison', comment: `${me.marker}-AVIS` });
    expect(text).not.toContain(me.adminId);
    expect(text).not.toContain(`${run}-maison-admin@example.invalid`);
    // Les données libres des événements (commentaires d'autrui) ne sont pas recopiées.
    expect(text).not.toContain(`${me.marker}-EVENEMENT`);
    expect(document.balances[0].summary).toMatchObject({ entitled: 25, consumed: 2, available: 23 });
    expect(document.attendance.dayApprovals[0]).toMatchObject({ workDate: '2031-03-03', approvedMinutes: 540 });
  });

  it('borne aussi une personne d’une autre organisation à ses propres données', async () => {
    asUser(foreign);
    const text = await (await invoke()).text();
    expect(JSON.parse(text).person.id).toBe(foreign.userId);
    expect(text).toContain(`${foreign.marker}-MOTIF`);
    expect(text).not.toContain(me.marker);
    expect(text).not.toContain(colleague.marker);
  });

  it('journalise chaque export sans son contenu', async () => {
    const before = (await exportsOf(me)).length;
    asUser(me);
    expect((await invoke()).status).toBe(200);
    const events = await exportsOf(me);
    expect(events).toHaveLength(before + 1);
    const latest = events.at(-1)!;
    expect(latest).toMatchObject({ subjectType: 'export', subjectId: me.userId,
      data: { format: 'tempo.personal-export.v1', counts: { leaveRequests: 1, attendancePunches: 2 } } });
    expect(JSON.stringify(events)).not.toContain(me.marker);
  });

  it('ne recopie pas les textes d’une demande transférée par l’ancien offboarding (relecture)', async () => {
    // Avant le lot 4, offboardUser réécrivait userId des demandes futures vers
    // le responsable : ces lignes peuvent subsister. Le motif reste celui du
    // partant, pas une donnée du responsable.
    const orgId = orgIds[0];
    const departedMarker = `${run}-PARTI`.toUpperCase();
    const departedId = (await db.user.create({ data: { organizationId: orgId, email: `${run}-parti@example.invalid`, firstName: 'Parti', lastName: 'Synthétique', status: 'DISABLED' } })).id;
    const chiefId = (await db.user.create({ data: { organizationId: orgId, email: `${run}-chef@example.invalid`, firstName: 'Chef', lastName: 'Synthétique', role: 'MANAGER' } })).id;
    const leaveTypeId = (await db.leaveType.findFirstOrThrow({ where: { organizationId: orgId } })).id;
    const requestId = (await db.leaveRequest.create({ data: {
      organizationId: orgId, userId: chiefId, leaveTypeId, startDate: '2031-06-02', endDate: '2031-06-03', chargedQuantity: 2, status: 'APPROVED',
      privateReason: `${departedMarker}-MOTIF`, publicComment: `${departedMarker}-COMMENTAIRE`, handoverNote: `${departedMarker}-RELAIS`,
    } })).id;
    await db.approvalStep.create({ data: { leaveRequestId: requestId, sequence: 1, approverUserId: me.adminId, requestVersion: 1, status: 'APPROVED', comment: `${departedMarker}-AVIS`, actedAt: new Date('2031-05-02T09:00:00.000Z') } });
    await db.leaveRequestEvent.create({ data: { requestId, type: 'transferred_on_offboard', actorId: me.adminId, data: { fromUserId: departedId, toUserId: chiefId } } });

    auth.requireUser.mockResolvedValue({ id: chiefId, organizationId: orgId, timezone: 'Europe/Paris' });
    const response = await invoke();
    expect(response.status).toBe(200);
    const text = await response.text();
    const document = JSON.parse(text);
    expect(document.leaveRequests).toHaveLength(1);
    expect(document.leaveRequests[0]).toMatchObject({ id: requestId, startDate: '2031-06-02', transferredOnOffboarding: true,
      privateReason: null, publicComment: null, handoverNote: null });
    expect(text).not.toContain(departedMarker);
    expect(text).not.toContain(departedId);
  });

  it('applique un budget dédié et refuse sans écrire d’audit au-delà', async () => {
    asUser(colleague);
    for (let i = 0; i < 5; i++) expect((await invoke()).status).toBe(200);
    const before = (await exportsOf(colleague)).length;
    const refused = await invoke();
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await refused.json()).detail).toContain('Réessayez');
    expect(await exportsOf(colleague)).toHaveLength(before);
  });
});
