import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
// Décision 5 (constats L2 et R3) : les demandes réattribuées par l'ancien
// offboardUser reviennent à la personne qui les a posées. La réparation ne
// change que le titulaire, laisse une trace sans rien de personnel, ne touche
// à aucun cas qu'elle ne couvre pas et peut être rejouée sans effet.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import { repairTransferredRequests } from '@/server/services/transfer-repair';
import { revealPrivateReason } from '@/server/services/private-reason-access';
import { exportPersonalData } from '@/server/services/personal-export';
import { isPrivateReasonAuthor } from '@/server/domain/private-reason';
import { emptySkipCounts } from '@/server/domain/transfer-repair';

const execute = promisify(execFile);
const run = `reparation-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const MARK = run.toUpperCase();
const ACTION = 'leave_request.transfer_reverted';
const READ_ACTION = 'leave_request.private_reason_read';
// Dates fixes : posées et validées le 27/07, transférées au départ le 27/08.
const POSED = new Date('2026-07-27T08:00:00.000Z');
const TRANSFERRED = new Date('2026-08-27T08:00:00.000Z');

type Case =
  | 'target' | 'targetDecided' | 'back' | 'backByHand' | 'missing' | 'foreignOrigin' | 'deletedOrigin' | 'moved' | 'ledger' | 'pending'
  | 'relay' | 'own' | 'scriptTarget';

const SNAPSHOT = {
  id: true, userId: true, status: true, startDate: true, endDate: true, startPart: true, endPart: true, chargedQuantity: true,
  publicComment: true, privateReason: true, handoverNote: true, backupUserId: true, submittedAt: true, decidedAt: true,
  version: true, updatedAt: true, leaveTypeId: true, policyId: true,
} as const;

describe.skipIf(!process.env.DATABASE_URL)('réparation des demandes transférées par l’ancien offboarding (décision 5)', () => {
  let orgA = '';
  let orgB = '';
  // Organisation dont la seule demande transférée n'est pas couverte : la
  // première écriture la trace quand même, une seule fois (relecture).
  let orgC = '';
  let adminId = '';
  let departedId = '';
  let otherId = '';
  let foreignId = '';
  let deletedId = '';
  let foreignRequestId = '';
  const ids = {} as Record<Case, string>;

  const requestsOf = (organizationId: string) => db.leaveRequest.findMany({ where: { organizationId }, orderBy: { id: 'asc' }, select: SNAPSHOT });
  const eventsOf = (organizationId: string) => db.leaveRequestEvent.findMany({
    where: { request: { organizationId } }, orderBy: [{ requestId: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
  });
  const repairAudits = (organizationId: string) => db.auditEvent.findMany({ where: { organizationId, action: ACTION } });
  const resultFor = (result: Awaited<ReturnType<typeof repairTransferredRequests>>, organizationId = orgA) =>
    result.organizations.find((organization) => organization.organizationId === organizationId);

  beforeAll(async () => {
    orgA = (await db.organization.create({ data: { name: run, slug: run } })).id;
    orgB = (await db.organization.create({ data: { name: `${run}-b`, slug: `${run}-b` } })).id;
    orgC = (await db.organization.create({ data: { name: `${run}-c`, slug: `${run}-c` } })).id;
    const person = (organizationId: string, key: string, extra: Record<string, unknown> = {}) => db.user.create({ data: {
      organizationId, email: `${run}-${key}@example.invalid`, firstName: `${MARK}-PRENOM-${key}`, lastName: `${MARK}-NOM-${key}`, ...extra,
    } });
    adminId = (await person(orgA, 'admin', { role: 'ADMIN' })).id;
    departedId = (await person(orgA, 'parti', { status: 'DISABLED', deactivatedAt: TRANSFERRED, offboardingProcessedAt: TRANSFERRED })).id;
    otherId = (await person(orgA, 'autre', { role: 'MANAGER' })).id;
    const backupId = (await person(orgA, 'relais')).id;
    foreignId = (await person(orgB, 'etranger')).id;
    // Compte supprimé après le transfert : identité anonymisée, textes de ses
    // propres demandes effacés (constat R5). Rien ne doit lui revenir.
    deletedId = (await person(orgA, 'supprime', { status: 'DISABLED', deactivatedAt: TRANSFERRED,
      offboardingProcessedAt: TRANSFERRED, deletedAt: TRANSFERRED })).id;
    const leaveTypeId = (await db.leaveType.create({ data: { organizationId: orgA, code: `R${Date.now() % 100000}`,
      label: 'Congé synthétique', requiresBalance: false } })).id;
    const foreignTypeId = (await db.leaveType.create({ data: { organizationId: orgB, code: `R${Date.now() % 100000}`,
      label: 'Congé synthétique', requiresBalance: false } })).id;

    let day = 1;
    const create = async (key: Case, userId: string, transfers: Array<{ from: string; to: string; type?: string }>) => {
      const date = `2031-06-${String(day++).padStart(2, '0')}`;
      const id = (await db.leaveRequest.create({ data: {
        organizationId: orgA, userId, leaveTypeId, startDate: date, endDate: date, chargedQuantity: 0, status: 'APPROVED',
        publicComment: `${MARK}-COMMENTAIRE-${key}`, privateReason: `${MARK}-MOTIF-${key}`, handoverNote: `${MARK}-CONSIGNE-${key}`,
        submittedAt: POSED, decidedAt: POSED,
      } })).id;
      await db.leaveRequestEvent.createMany({ data: [
        { requestId: id, type: 'created', actorId: departedId, createdAt: POSED },
        { requestId: id, type: 'approved', actorId: adminId, createdAt: POSED },
        ...transfers.map((transfer, index) => ({
          requestId: id, type: transfer.type ?? 'transferred_on_offboard', actorId: transfer.type ? null : adminId,
          data: { fromUserId: transfer.from, toUserId: transfer.to },
          createdAt: new Date(TRANSFERRED.getTime() + index * 60_000),
        })),
      ] });
      ids[key] = id;
      return id;
    };
    const fromDeparted = [{ from: departedId, to: adminId }];

    await create('target', adminId, fromDeparted);
    await create('targetDecided', adminId, fromDeparted);
    // Une étape déjà décidée n'empêche pas le retour : seule l'attente le bloque.
    await db.approvalStep.create({ data: { leaveRequestId: ids.targetDecided, sequence: 1, approverUserId: otherId,
      status: 'APPROVED', actedById: otherId, actedAt: POSED, requestVersion: 1 } });
    await create('back', departedId, [...fromDeparted, { from: adminId, to: departedId, type: 'transfer_reverted' }]);
    await create('backByHand', departedId, fromDeparted);
    await create('missing', adminId, [{ from: `${run}-inconnu`, to: adminId }]);
    await create('foreignOrigin', adminId, [{ from: foreignId, to: adminId }]);
    await create('deletedOrigin', adminId, [{ from: deletedId, to: adminId }]);
    await create('moved', otherId, fromDeparted);
    await create('ledger', adminId, fromDeparted);
    const account = await db.leaveBalanceAccount.create({ data: { userId: departedId, leaveTypeId, periodStart: '2031-06-01', periodEnd: '2032-05-31' } });
    await db.leaveBalanceTransaction.create({ data: { accountId: account.id, requestId: ids.ledger, type: 'CONSUMPTION',
      quantity: -1, effectiveDate: '2031-06-09' } });
    await create('pending', adminId, fromDeparted);
    await db.approvalStep.create({ data: { leaveRequestId: ids.pending, sequence: 1, approverUserId: otherId, requestVersion: 1 } });
    await create('relay', adminId, fromDeparted);
    await db.leaveHandover.create({ data: { organizationId: orgA, requestId: ids.relay, backupUserId: backupId, status: 'ACCEPTED',
      startDate: '2031-06-11', endDate: '2031-06-11', startPart: 'FULL', endPart: 'FULL' } });
    await create('own', adminId, []);

    foreignRequestId = (await db.leaveRequest.create({ data: { organizationId: orgB, userId: foreignId, leaveTypeId: foreignTypeId,
      startDate: '2031-06-02', endDate: '2031-06-02', chargedQuantity: 0, status: 'APPROVED', privateReason: `${MARK}-MOTIF-B` } })).id;
    await db.leaveRequestEvent.create({ data: { requestId: foreignRequestId, type: 'created', actorId: foreignId, createdAt: POSED } });

    const departedC = (await person(orgC, 'parti-c', { status: 'DISABLED', deactivatedAt: TRANSFERRED, offboardingProcessedAt: TRANSFERRED })).id;
    const holderC = (await person(orgC, 'chef-c', { role: 'MANAGER' })).id;
    const typeC = (await db.leaveType.create({ data: { organizationId: orgC, code: `R${Date.now() % 100000}`,
      label: 'Congé synthétique', requiresBalance: false } })).id;
    const pendingC = (await db.leaveRequest.create({ data: { organizationId: orgC, userId: holderC, leaveTypeId: typeC,
      startDate: '2031-06-03', endDate: '2031-06-03', chargedQuantity: 0, status: 'PENDING', privateReason: `${MARK}-MOTIF-C` } })).id;
    await db.leaveRequestEvent.create({ data: { requestId: pendingC, type: 'transferred_on_offboard', actorId: holderC,
      createdAt: TRANSFERRED, data: { fromUserId: departedC, toUserId: holderC } } });
    await db.approvalStep.create({ data: { leaveRequestId: pendingC, sequence: 1, approverUserId: holderC, requestVersion: 1 } });
  });

  afterAll(async () => {
    const organizations = [orgA, orgB, orgC].filter(Boolean);
    if (!organizations.length) return;
    await db.auditEvent.deleteMany({ where: { organizationId: { in: organizations } } });
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: { organizationId: { in: organizations } } } } }));
    await db.leaveBalanceAccount.deleteMany({ where: { user: { organizationId: { in: organizations } } } });
    await db.leaveRequest.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.leaveType.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.user.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.organization.deleteMany({ where: { id: { in: organizations } } });
  });

  const expectedSkips = (alreadyReverted: number) => ({
    already_reverted: alreadyReverted, origin_not_found: 1, origin_other_organization: 1, origin_deleted: 1, holder_changed: 1,
    ledger_entries: 1, pending_approval: 1, handover: 1,
  });

  it('la simulation compte sans rien écrire', async () => {
    const before = { a: await requestsOf(orgA), b: await requestsOf(orgB), events: await eventsOf(orgA) };
    const result = await repairTransferredRequests({ apply: false });
    expect(result.apply).toBe(false);
    expect(resultFor(result)).toEqual({ organizationId: orgA, examined: 11, reverted: 2, skipped: expectedSkips(2) });
    expect(result.organizations.some((organization) => organization.organizationId === orgB)).toBe(false);
    expect(await requestsOf(orgA)).toEqual(before.a);
    expect(await requestsOf(orgB)).toEqual(before.b);
    expect(await eventsOf(orgA)).toEqual(before.events);
    expect(await repairAudits(orgA)).toHaveLength(0);
  });

  it('--apply rend la demande à son auteur, sans rien changer d’autre, avec un événement et un audit', async () => {
    const before = new Map((await requestsOf(orgA)).map((request) => [request.id, request]));
    const result = await repairTransferredRequests({ apply: true });
    expect(result.apply).toBe(true);
    expect(resultFor(result)).toEqual({ organizationId: orgA, examined: 11, reverted: 2, skipped: expectedSkips(2) });

    for (const key of ['target', 'targetDecided'] as const) {
      const after = await db.leaveRequest.findUniqueOrThrow({ where: { id: ids[key] }, select: SNAPSHOT });
      const previous = before.get(ids[key])!;
      expect(previous.userId).toBe(adminId);
      // Seul le titulaire change : statut, dates, textes, décisions et version restent.
      expect(after).toEqual({ ...previous, userId: departedId, updatedAt: after.updatedAt });
      const reverted = await db.leaveRequestEvent.findMany({ where: { requestId: ids[key], type: 'transfer_reverted' } });
      expect(reverted).toHaveLength(1);
      expect(reverted[0]).toMatchObject({ actorId: null, data: { fromUserId: adminId, toUserId: departedId } });
      // L'historique du transfert reste en place.
      expect(await db.leaveRequestEvent.count({ where: { requestId: ids[key], type: 'transferred_on_offboard' } })).toBe(1);
    }
    expect(await db.approvalStep.findFirstOrThrow({ where: { leaveRequestId: ids.targetDecided } }))
      .toMatchObject({ status: 'APPROVED', approverUserId: otherId });

    const audits = await repairAudits(orgA);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorId: null, subjectType: 'organization', subjectId: orgA,
      data: { reverted: 2, skipped: expectedSkips(2) } });
    const serialized = JSON.stringify(audits[0].data);
    // Rien n'a été rendu dans l'organisation C : l'audit trace tout de même ce
    // qui a été examiné et laissé à traiter à la main.
    const skippedC = { ...emptySkipCounts(), pending_approval: 1 };
    expect(resultFor(result, orgC)).toEqual({ organizationId: orgC, examined: 1, reverted: 0, skipped: skippedC });
    const auditsC = await repairAudits(orgC);
    expect(auditsC).toHaveLength(1);
    expect(auditsC[0]).toMatchObject({ actorId: null, subjectType: 'organization', subjectId: orgC,
      data: { reverted: 0, skipped: skippedC } });
    for (const text of [MARK, '@', adminId, departedId, otherId, foreignId]) expect(serialized).not.toContain(text);
  });

  it('chaque cas non couvert reste intact', async () => {
    const after = new Map((await requestsOf(orgA)).map((request) => [request.id, request]));
    const holders: Record<Exclude<Case, 'target' | 'targetDecided' | 'scriptTarget'>, string> = {
      back: departedId, backByHand: departedId, missing: adminId, foreignOrigin: adminId, deletedOrigin: adminId, moved: otherId,
      ledger: adminId, pending: adminId, relay: adminId, own: adminId,
    };
    for (const [key, holder] of Object.entries(holders) as Array<[keyof typeof holders, string]>) {
      expect(after.get(ids[key])).toMatchObject({ userId: holder, version: 1, status: 'APPROVED',
        privateReason: `${MARK}-MOTIF-${key}`, publicComment: `${MARK}-COMMENTAIRE-${key}` });
      const reverts = await db.leaveRequestEvent.count({ where: { requestId: ids[key], type: 'transfer_reverted' } });
      expect(reverts).toBe(key === 'back' ? 1 : 0);
    }
    expect(await db.leaveBalanceTransaction.count({ where: { requestId: ids.ledger } })).toBe(1);
    expect(await db.approvalStep.findFirstOrThrow({ where: { leaveRequestId: ids.pending } })).toMatchObject({ status: 'PENDING' });
    expect(await db.leaveHandover.findUniqueOrThrow({ where: { requestId: ids.relay } })).toMatchObject({ status: 'ACCEPTED' });
  });

  it('une seconde exécution ne change rien', async () => {
    const before = { requests: await requestsOf(orgA), events: await eventsOf(orgA), audits: await repairAudits(orgA),
      auditsC: await repairAudits(orgC), requestsC: await requestsOf(orgC) };
    const result = await repairTransferredRequests({ apply: true });
    expect(resultFor(result)).toEqual({ organizationId: orgA, examined: 11, reverted: 0, skipped: expectedSkips(4) });
    expect(await requestsOf(orgA)).toEqual(before.requests);
    expect(await eventsOf(orgA)).toEqual(before.events);
    expect(await repairAudits(orgA)).toEqual(before.audits);
    expect(await requestsOf(orgC)).toEqual(before.requestsC);
    expect(await repairAudits(orgC)).toEqual(before.auditsC);
  });

  it('l’autre organisation reste intacte', async () => {
    expect(await db.leaveRequest.findUniqueOrThrow({ where: { id: foreignRequestId } }))
      .toMatchObject({ userId: foreignId, status: 'APPROVED', version: 1 });
    expect(await db.leaveRequest.count({ where: { userId: foreignId } })).toBe(1);
    expect(await db.auditEvent.count({ where: { organizationId: orgB } })).toBe(0);
    expect(await db.leaveRequestEvent.count({ where: { request: { organizationId: orgB } } })).toBe(1);
  });

  it('la demande rendue est traitée comme celle de son auteur : motif, trace et export personnel', async () => {
    const request = await db.leaveRequest.findUniqueOrThrow({ where: { id: ids.target },
      include: { events: { orderBy: { createdAt: 'asc' } } } });
    const eventTypes = request.events.map((event) => event.type);
    expect(isPrivateReasonAuthor({ readerId: departedId, requestUserId: request.userId, eventTypes })).toBe(true);
    expect(isPrivateReasonAuthor({ readerId: adminId, requestUserId: request.userId, eventTypes })).toBe(false);

    // L'auteur lit son motif sans trace ; l'administration le lit, au nom de l'auteur.
    expect(await revealPrivateReason({ id: departedId, organizationId: orgA }, request, 'page')).toBe(`${MARK}-MOTIF-target`);
    expect(await db.auditEvent.count({ where: { organizationId: orgA, action: READ_ACTION, actorId: departedId } })).toBe(0);
    expect(await revealPrivateReason({ id: adminId, organizationId: orgA }, request, 'page')).toBe(`${MARK}-MOTIF-target`);
    const reads = await db.auditEvent.findMany({ where: { organizationId: orgA, action: READ_ACTION, actorId: adminId, subjectId: ids.target } });
    expect(reads).toHaveLength(1);
    expect(reads[0].data).toEqual({ day: expect.any(String), channel: 'page', ownerId: departedId });

    // L'export de l'auteur reprend ses textes ; celui de l'ancien titulaire ne contient plus la demande.
    const authorExport = await exportPersonalData({ id: departedId, organizationId: orgA });
    expect(authorExport.leaveRequests.find((entry) => entry.id === ids.target)).toMatchObject({
      transferredOnOffboarding: false, privateReason: `${MARK}-MOTIF-target`, publicComment: `${MARK}-COMMENTAIRE-target`,
      handoverNote: `${MARK}-CONSIGNE-target`,
    });
    const holderExport = await exportPersonalData({ id: adminId, organizationId: orgA });
    expect(holderExport.leaveRequests.some((entry) => entry.id === ids.target)).toBe(false);
  });

  it('le script simule par défaut, écrit avec --apply, ne sort que des comptes et se rejoue sans effet', async () => {
    const date = '2031-06-20';
    const leaveTypeId = (await db.leaveType.findFirstOrThrow({ where: { organizationId: orgA } })).id;
    ids.scriptTarget = (await db.leaveRequest.create({ data: { organizationId: orgA, userId: adminId, leaveTypeId,
      startDate: date, endDate: date, chargedQuantity: 0, status: 'APPROVED', privateReason: `${MARK}-MOTIF-script` } })).id;
    await db.leaveRequestEvent.create({ data: { requestId: ids.scriptTarget, type: 'transferred_on_offboard', actorId: adminId,
      createdAt: TRANSFERRED, data: { fromUserId: departedId, toUserId: adminId } } });
    const script = (args: string[] = []) => execute('pnpm', ['exec', 'tsx', 'scripts/repair-transferred-requests.ts', ...args],
      { env: { ...process.env, TEMPO_ENV: 'dev' } });
    const revertedCount = (stdout: string) => Number(/Demandes (?:à rendre|rendues) à leur auteur : (\d+)/.exec(stdout)?.[1]);

    const simulation = await script();
    expect(simulation.stdout).toContain('Simulation');
    expect(revertedCount(simulation.stdout)).toBeGreaterThanOrEqual(1);
    expect((await db.leaveRequest.findUniqueOrThrow({ where: { id: ids.scriptTarget } })).userId).toBe(adminId);

    const applied = await script(['--apply']);
    expect(revertedCount(applied.stdout)).toBeGreaterThanOrEqual(1);
    expect((await db.leaveRequest.findUniqueOrThrow({ where: { id: ids.scriptTarget } })).userId).toBe(departedId);

    const again = await script(['--apply']);
    expect(revertedCount(again.stdout)).toBe(0);
    for (const output of [simulation, applied, again].map(({ stdout, stderr }) => `${stdout}${stderr}`)) {
      for (const text of [MARK, '@', orgA, adminId, departedId, 'tempo:tempo']) expect(output).not.toContain(text);
    }
  }, 120_000);
});
