import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { offboardUser } from '@/server/services/offboarding';
import { ensureAccount, postTransaction } from '@/server/services/balances';
import { withSerializable } from '@/server/services/transactions';
import { todayISO, addDays } from '@/lib/dates';
import { canViewRequest } from '@/server/services/leave-requests';

const RUN = `offboard-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;

describe.skipIf(!hasDb)('Offboarding — annulation et restitution (Décision David 2026-10-02)', () => {
  let organizationId = '';
  let admin: User;
  let manager: User;
  let employee: User;
  let leaveTypeId = '';
  let effectiveDate = '';
  let futureStart = '';
  let futureEnd = '';
  let straddleStart = '';
  let straddleEnd = '';
  let approvedReqId = '';
  let pendingReqId = '';
  let straddleReqId = '';

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: RUN, slug: RUN } })).id;
    await db.holidayCalendar.create({ data: { organizationId, name: 'Calendrier sans férié' } });
    
    const [adminRole, managerRole, employeeRole] = await Promise.all([
      db.aclRole.create({ data: { organizationId, name: 'Administration', permissions: ['user.manage', 'balance.adjust', 'balance.allocate'] } }),
      db.aclRole.create({ data: { organizationId, name: 'Responsable', permissions: ['request.approve.any', 'request.view.all'] } }),
      db.aclRole.create({ data: { organizationId, name: 'Personne', permissions: ['request.create.self', 'request.edit.self', 'request.cancel.self'] } }),
    ]);
    
    admin = await db.user.create({ data: { organizationId, email: `${RUN}-admin@test.local`, firstName: 'Admin', lastName: 'Test' } });
    manager = await db.user.create({ data: { organizationId, email: `${RUN}-manager@test.local`, firstName: 'Responsable', lastName: 'Test' } });
    employee = await db.user.create({ data: { organizationId, email: `${RUN}-employee@test.local`, firstName: 'Employé', lastName: 'Test', managerId: manager.id } });
    
    await db.userAclRole.createMany({ data: [
      { userId: admin.id, roleId: adminRole.id },
      { userId: manager.id, roleId: managerRole.id },
      { userId: employee.id, roleId: employeeRole.id },
    ] });

    const type = await db.leaveType.create({ data: { organizationId, code: 'T-TEST', label: 'Congés Test', requiresBalance: true } });
    await db.leavePolicy.create({ data: { leaveTypeId: type.id, name: 'Politique Test', carryoverLimit: null, allowNegative: false, negativeLimit: 0, minimumNoticeDays: 0 } });
    leaveTypeId = type.id;

    const today = todayISO();
    effectiveDate = today;
    futureStart = addDays(today, 10); // Lundi
    futureEnd = addDays(today, 12);   // Mercredi
    straddleStart = addDays(today, -2); // Vendredi dernier
    straddleEnd = addDays(today, 2);    // Mardi prochain

    // Crédit de solde pour l'employé
    await withSerializable(async (tx) => {
      const account = await ensureAccount(tx, employee.id, leaveTypeId, new Date().getFullYear());
      await postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity: 20, effectiveDate: today, reason: 'Allocation initiale' });
    });

    // 1. Demande APPROUVÉE à venir
    const req1 = await db.leaveRequest.create({
      data: {
        userId: employee.id,
        organizationId,
        leaveTypeId,
        startDate: futureStart,
        endDate: futureEnd,
        startPart: 'FULL',
        endPart: 'FULL',
        status: 'APPROVED',
        chargedQuantity: 3,
        privateReason: 'Motif privé du partant',
      },
    });
    approvedReqId = req1.id;
    await withSerializable(async (tx) => {
      const account = await ensureAccount(tx, employee.id, leaveTypeId, new Date().getFullYear());
      await postTransaction(tx, { accountId: account.id, type: 'RESERVATION', quantity: -3, effectiveDate: futureStart, requestId: approvedReqId, reason: 'Réservation' });
      await postTransaction(tx, { accountId: account.id, type: 'RESERVATION_RELEASE', quantity: 3, effectiveDate: futureStart, requestId: approvedReqId, reason: 'Libération' });
      await postTransaction(tx, { accountId: account.id, type: 'CONSUMPTION', quantity: -3, effectiveDate: futureStart, requestId: approvedReqId, reason: 'Consommation' });
    });

    // 2. Demande PENDING à venir
    const req2 = await db.leaveRequest.create({
      data: {
        userId: employee.id,
        organizationId,
        leaveTypeId,
        startDate: addDays(today, 20),
        endDate: addDays(today, 21),
        startPart: 'FULL',
        endPart: 'FULL',
        status: 'PENDING',
        chargedQuantity: 2,
      },
    });
    pendingReqId = req2.id;
    await withSerializable(async (tx) => {
      const account = await ensureAccount(tx, employee.id, leaveTypeId, new Date().getFullYear());
      await postTransaction(tx, { accountId: account.id, type: 'RESERVATION', quantity: -2, effectiveDate: addDays(today, 20), requestId: pendingReqId, reason: 'Réservation' });
    });
    await db.approvalStep.create({ data: { leaveRequestId: pendingReqId, approverUserId: manager.id, status: 'PENDING', sequence: 1, requestVersion: req2.version } });

    // 3. Demande à cheval (straddling)
    const req3 = await db.leaveRequest.create({
      data: {
        userId: employee.id,
        organizationId,
        leaveTypeId,
        startDate: straddleStart,
        endDate: straddleEnd,
        startPart: 'FULL',
        endPart: 'FULL',
        status: 'APPROVED',
        chargedQuantity: 5,
      },
    });
    straddleReqId = req3.id;
    await withSerializable(async (tx) => {
      const account = await ensureAccount(tx, employee.id, leaveTypeId, new Date().getFullYear());
      await postTransaction(tx, { accountId: account.id, type: 'RESERVATION', quantity: -5, effectiveDate: straddleStart, requestId: straddleReqId, reason: 'Réservation' });
      await postTransaction(tx, { accountId: account.id, type: 'RESERVATION_RELEASE', quantity: 5, effectiveDate: straddleStart, requestId: straddleReqId, reason: 'Libération' });
      await postTransaction(tx, { accountId: account.id, type: 'CONSUMPTION', quantity: -5, effectiveDate: straddleStart, requestId: straddleReqId, reason: 'Consommation' });
    });
  }, 120_000);

  afterAll(async () => {
    if (!organizationId) return;
    const inOrg = { organizationId };
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
    await db.leaveBalanceAccount.deleteMany({ where: { user: inOrg } });
    await db.message.deleteMany({ where: inOrg });
    await db.emailOutbox.deleteMany({ where: inOrg });
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.leaveRequestEvent.deleteMany({ where: { request: inOrg } });
    await db.approvalStep.deleteMany({ where: { leaveRequest: inOrg } });
    await db.leaveRequest.deleteMany({ where: inOrg });
    await db.leavePolicy.deleteMany({ where: { leaveType: inOrg } });
    await db.leaveType.deleteMany({ where: inOrg });
    await db.userAclRole.deleteMany({ where: { user: inOrg } });
    await db.user.deleteMany({ where: inOrg });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('a. Annule une demande APPROUVÉE à venir et restitue le solde', async () => {
    const result = await offboardUser(employee.id, admin.id, organizationId, { effectiveDate });
    expect(result.cancelledRequests).toBe(2); // req1 + req2
    expect(result.straddlingRequests).toHaveLength(1);

    const req = await db.leaveRequest.findUniqueOrThrow({ where: { id: approvedReqId } });
    expect(req.status).toBe('CANCELLED');
    expect(req.userId).toBe(employee.id); // Pas de transfert

    const txs = await db.leaveBalanceTransaction.findMany({ where: { requestId: approvedReqId } });
    const netConsumption = txs.filter(t => t.type === 'CONSUMPTION' || t.type === 'RESTITUTION').reduce((s, t) => s + Number(t.quantity), 0);
    expect(netConsumption).toBe(0);

    const events = await db.leaveRequestEvent.findMany({ where: { requestId: approvedReqId } });
    expect(events.some(e => e.type === 'cancelled_on_offboard')).toBe(true);
  });

  it('b. Libère la réservation d’une demande PENDING et obsolète les étapes', async () => {
    const req = await db.leaveRequest.findUniqueOrThrow({ where: { id: pendingReqId } });
    expect(req.status).toBe('CANCELLED');
    
    const steps = await db.approvalStep.findMany({ where: { leaveRequestId: pendingReqId } });
    expect(steps.every(s => s.status === 'OBSOLETE')).toBe(true);

    const txs = await db.leaveBalanceTransaction.findMany({ where: { requestId: pendingReqId } });
    const netReservation = txs.filter(t => t.type === 'RESERVATION' || t.type === 'RESERVATION_RELEASE').reduce((s, t) => s + Number(t.quantity), 0);
    expect(netReservation).toBe(0);
  });

  it('c. Idempotence : second appel sans effet', async () => {
    const before = await db.leaveBalanceTransaction.count({ where: { account: { user: { id: employee.id } } } });
    const result = await offboardUser(employee.id, admin.id, organizationId, { effectiveDate });
    expect(result.cancelledRequests).toBe(0);
    const after = await db.leaveBalanceTransaction.count({ where: { account: { user: { id: employee.id } } } });
    expect(after).toBe(before);
  });

  it('d. Rien n’est passé au nom du responsable : ni absence, ni solde, ni motif', async () => {
    const req = await db.leaveRequest.findUniqueOrThrow({ where: { id: approvedReqId } });
    expect(req.userId).toBe(employee.id);
    expect(await db.leaveRequest.count({ where: { userId: manager.id } })).toBe(0);
    expect(await db.leaveBalanceAccount.count({ where: { userId: manager.id } })).toBe(0);
    // Le responsable reste un lecteur habilité de la demande, jamais son demandeur.
    const managerUser = await db.user.findUniqueOrThrow({ where: { id: manager.id } });
    expect(await canViewRequest(managerUser, req)).toBe(true);
    expect(req.userId).not.toBe(manager.id);
  });

  it('e. La demande à cheval reste intacte', async () => {
    const req = await db.leaveRequest.findUniqueOrThrow({ where: { id: straddleReqId } });
    expect(req.status).toBe('APPROVED');
    const txs = await db.leaveBalanceTransaction.findMany({ where: { requestId: straddleReqId } });
    expect(txs.length).toBe(3); // Pas de restitution
  });

  it('f. Les comptes du partant sont gelés', async () => {
    const accounts = await db.leaveBalanceAccount.findMany({ where: { userId: employee.id } });
    expect(accounts.every(a => a.frozen)).toBe(true);
  });

  it('g. Le message au responsable est correct', async () => {
    const messages = await db.message.findMany({ where: { recipientId: manager.id } });
    const msg = messages.find(m => m.subject.includes('Offboarding'));
    expect(msg).toBeDefined();
    expect(msg?.body).toContain('2 absence(s) à venir ont été annulées');
    expect(msg?.body).toContain('1 absence(s) déjà commencée(s)');
    expect(msg?.body).not.toContain('Motif privé');
    expect(msg?.body).not.toContain('Congés Test'); // Pas de libellé de type
  });
});
