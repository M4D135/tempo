import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/server/db';

// Constat R3 (rapport H §11) : une lecture du motif privé par quelqu'un d'autre
// que le titulaire laisse une trace d'audit, une seule par lecteur, demande et
// jour, et jamais le motif lui-même.

const auth = vi.hoisted(() => ({ requireUser: vi.fn() }));
vi.mock('@/server/auth', () => ({ requireUser: auth.requireUser, SESSION_COOKIE: 'test', AuthError: class extends Error {
  constructor(public status: number, message: string) { super(message); }
} }));
import { GET as readRequest } from '@/app/api/v1/leave-requests/[id]/route';

const ACTION = 'leave_request.private_reason_read';
const run = `motif-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const privateText = `MOTIF_PRIVE_SYNTHETIQUE_${run}`;

const invoke = (id: string) => readRequest(
  new Request(`https://tempo.test/api/v1/leave-requests/${id}`),
  { params: Promise.resolve({ id }) },
);

describe.skipIf(!process.env.DATABASE_URL)('audit de lecture du motif privé (PostgreSQL, ACL réelles)', () => {
  let organizationId = '';
  let foreignOrgId = '';
  let ownerId = '';
  let adminId = '';
  let managerId = '';
  let foreignAdminId = '';
  let requestId = '';
  let silentRequestId = '';
  const viewer = (id: string, org = organizationId, timezone = 'Europe/Paris') => ({ id, organizationId: org, timezone });
  const readEvents = (actorId: string, subjectId = requestId) => db.auditEvent.findMany({
    where: { organizationId, action: ACTION, actorId, subjectId },
    orderBy: { createdAt: 'asc' },
  });

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: run, slug: run } })).id;
    foreignOrgId = (await db.organization.create({ data: { name: `${run}-foreign`, slug: `${run}-foreign` } })).id;
    // Aucune ACL dans ces organisations : les rôles historiques s'appliquent
    // (ADMIN voit toute l'organisation, MANAGER seulement son périmètre).
    ownerId = (await db.user.create({ data: { organizationId, email: `${run}-owner@example.invalid`, firstName: 'Titulaire', lastName: 'Synthétique' } })).id;
    adminId = (await db.user.create({ data: { organizationId, email: `${run}-admin@example.invalid`, firstName: 'Admin', lastName: 'Valideur', role: 'ADMIN' } })).id;
    managerId = (await db.user.create({ data: { organizationId, email: `${run}-manager@example.invalid`, firstName: 'Manager', lastName: 'Valideur', role: 'MANAGER' } })).id;
    foreignAdminId = (await db.user.create({ data: { organizationId: foreignOrgId, email: `${run}-foreign@example.invalid`, firstName: 'Admin', lastName: 'Étranger', role: 'ADMIN' } })).id;
    const leaveTypeId = (await db.leaveType.create({ data: { organizationId, code: `M${Date.now() % 100000}`, label: 'Absence synthétique', requiresBalance: false } })).id;
    const base = { organizationId, userId: ownerId, leaveTypeId, startDate: '2031-03-04', endDate: '2031-03-04', chargedQuantity: 1, status: 'PENDING' as const };
    requestId = (await db.leaveRequest.create({ data: { ...base, privateReason: privateText } })).id;
    silentRequestId = (await db.leaveRequest.create({ data: { ...base, startDate: '2031-03-05', endDate: '2031-03-05', privateReason: null } })).id;
    await db.approvalStep.createMany({ data: [requestId, silentRequestId].flatMap((leaveRequestId) => [
      { leaveRequestId, sequence: 1, approverUserId: managerId, requestVersion: 1 },
      { leaveRequestId, sequence: 2, approverUserId: adminId, requestVersion: 1 },
    ]) });
  });

  beforeEach(() => {
    auth.requireUser.mockReset();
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

  it('le titulaire lit son motif sans écrire d’audit', async () => {
    auth.requireUser.mockResolvedValue(viewer(ownerId));
    const response = await invoke(requestId);
    expect(response.status).toBe(200);
    expect((await response.json()).privateReason).toBe(privateText);
    expect(await db.auditEvent.count({ where: { organizationId, action: ACTION } })).toBe(0);
  });

  it('un valideur qui voit toute l’organisation lit le motif : un seul audit par jour, sans le motif', async () => {
    auth.requireUser.mockResolvedValue(viewer(adminId));
    for (let i = 0; i < 3; i++) {
      const response = await invoke(requestId);
      expect(response.status).toBe(200);
      expect((await response.json()).privateReason).toBe(privateText);
    }
    const events = await readEvents(adminId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorId: adminId, subjectType: 'leave_request', subjectId: requestId,
      data: { channel: 'api', ownerId } });
    expect(JSON.stringify(events)).not.toContain(privateText);
  });

  it('un valideur sans accès au motif ne le reçoit pas et n’est pas tracé', async () => {
    auth.requireUser.mockResolvedValue(viewer(managerId));
    const response = await invoke(requestId);
    expect(response.status).toBe(200);
    expect((await response.json()).privateReason).toBeNull();
    expect(await readEvents(managerId)).toHaveLength(0);
  });

  it('une autre organisation n’obtient ni la demande ni une trace', async () => {
    auth.requireUser.mockResolvedValue(viewer(foreignAdminId, foreignOrgId));
    expect((await invoke(requestId)).status).toBe(404);
    expect(await db.auditEvent.count({ where: { action: ACTION, actorId: foreignAdminId } })).toBe(0);
  });

  it('une demande sans motif ne produit aucune trace', async () => {
    auth.requireUser.mockResolvedValue(viewer(adminId));
    const response = await invoke(silentRequestId);
    expect((await response.json()).privateReason).toBeNull();
    expect(await readEvents(adminId, silentRequestId)).toHaveLength(0);
  });

  it('la page de détail partage la fenêtre : jour civil du lecteur, lectures simultanées comprises', async () => {
    const { revealPrivateReason } = await import('@/server/services/private-reason-access');
    const request = await db.leaveRequest.findUniqueOrThrow({ where: { id: requestId }, include: { events: { select: { type: true } } } });
    const admin = viewer(adminId, organizationId, 'Europe/Paris');
    const dayEvents = async (day: string) => (await readEvents(adminId)).filter((event) => (event.data as { day?: string }).day === day);

    // 22:30 UTC le 4 mars = 23:30 à Paris ; 23:30 UTC = 00:30 le 5 mars à Paris.
    const lateEvening = new Date('2031-03-04T22:30:00.000Z');
    const reads = await Promise.all(Array.from({ length: 5 }, () => revealPrivateReason(admin, request, 'page', { now: lateEvening })));
    expect(reads.every((value) => value === privateText)).toBe(true);
    expect(await dayEvents('2031-03-04')).toHaveLength(1);
    expect((await dayEvents('2031-03-04'))[0].data).toMatchObject({ channel: 'page' });

    await revealPrivateReason(admin, request, 'api', { now: new Date('2031-03-04T10:00:00.000Z') });
    expect(await dayEvents('2031-03-04')).toHaveLength(1);

    await revealPrivateReason(admin, request, 'page', { now: new Date('2031-03-04T23:30:00.000Z') });
    expect(await dayEvents('2031-03-05')).toHaveLength(1);

    // Le titulaire, même par la page, n'écrit rien.
    expect(await revealPrivateReason(viewer(ownerId), request, 'page', { now: lateEvening })).toBe(privateText);
    expect(await readEvents(ownerId)).toHaveLength(0);
    expect(JSON.stringify(await readEvents(adminId))).not.toContain(privateText);
  });

  it('une demande transférée par l’ancien offboarding ne rend pas le motif du partant à son nouveau titulaire (relecture)', async () => {
    // Avant le lot 4, offboardUser réécrivait userId vers le responsable sans
    // effacer le motif : le responsable n'en est pas l'auteur.
    const departedText = `MOTIF_DU_PARTANT_${run}`;
    const leaveTypeId = (await db.leaveType.findFirstOrThrow({ where: { organizationId } })).id;
    const transferredId = (await db.leaveRequest.create({ data: { organizationId, userId: managerId, leaveTypeId,
      startDate: '2031-03-10', endDate: '2031-03-10', chargedQuantity: 1, status: 'APPROVED', privateReason: departedText } })).id;
    await db.leaveRequestEvent.create({ data: { requestId: transferredId, type: 'transferred_on_offboard', actorId: adminId,
      data: { fromUserId: ownerId, toUserId: managerId } } });

    auth.requireUser.mockResolvedValue(viewer(managerId));
    const asManager = await invoke(transferredId);
    expect(asManager.status).toBe(200);
    expect((await asManager.json()).privateReason).toBeNull();
    expect(await readEvents(managerId, transferredId)).toHaveLength(0);

    // Qui voit toute l'organisation le lit encore, et cette lecture est tracée.
    auth.requireUser.mockResolvedValue(viewer(adminId));
    expect((await (await invoke(transferredId)).json()).privateReason).toBe(departedText);
    const events = await readEvents(adminId, transferredId);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(departedText);
    // La trace nomme la personne dont le motif a été lu (le partant), pas le
    // titulaire actuel (relecture croisée, défaut 2).
    expect(events[0].data).toMatchObject({ channel: 'api', ownerId, holderId: managerId, transferred: true });
  });

  it('le nouveau titulaire qui voit toute l’organisation laisse une trace au nom du partant (relecture croisée)', async () => {
    const { revealPrivateReason } = await import('@/server/services/private-reason-access');
    const departedText = `MOTIF_DU_PARTANT_ADMIN_${run}`;
    const leaveTypeId = (await db.leaveType.findFirstOrThrow({ where: { organizationId } })).id;
    const transferredId = (await db.leaveRequest.create({ data: { organizationId, userId: adminId, leaveTypeId,
      startDate: '2031-03-11', endDate: '2031-03-11', chargedQuantity: 1, status: 'APPROVED', privateReason: departedText } })).id;
    await db.leaveRequestEvent.create({ data: { requestId: transferredId, type: 'transferred_on_offboard', actorId: adminId,
      data: { fromUserId: ownerId, toUserId: adminId } } });
    const request = await db.leaveRequest.findUniqueOrThrow({ where: { id: transferredId }, include: { events: true } });

    expect(await revealPrivateReason(viewer(adminId), request, 'page')).toBe(departedText);
    const events = await readEvents(adminId, transferredId);
    expect(events).toHaveLength(1);
    expect(events[0].actorId).toBe(adminId);
    expect(events[0].data).toMatchObject({ channel: 'page', ownerId, holderId: adminId, transferred: true });
    expect(JSON.stringify(events)).not.toContain(departedText);
  });

  it('refuse de rendre le motif d’une demande d’une autre organisation', async () => {
    const { revealPrivateReason } = await import('@/server/services/private-reason-access');
    const request = await db.leaveRequest.findUniqueOrThrow({ where: { id: requestId }, include: { events: { select: { type: true } } } });
    expect(await revealPrivateReason(viewer(foreignAdminId, foreignOrgId), request, 'page')).toBeNull();
    expect(await db.auditEvent.count({ where: { action: ACTION, actorId: foreignAdminId } })).toBe(0);
  });
});
