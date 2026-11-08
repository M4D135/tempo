import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
// Constat L6 (défaut F3) : sans report projeté, un congé de janvier posé en
// décembre sur un exercice encore vide est refusé avec un message qui le dit,
// et l'administration est prévenue à partir du 1er novembre.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { createRequest, simulateRequest, submitRequest } from '@/server/services/leave-requests';
import { ensureAccount, postTransaction } from '@/server/services/balances';
import { withSerializable } from '@/server/services/transactions';
import { notifyUnfundedNextExercise } from '@/server/services/reminders';
import { saturdayMarkers } from '../helpers/holiday-years';

const RUN = `unfunded-${Date.now()}`;

describe.skipIf(!process.env.DATABASE_URL)('exercice suivant non alimenté', () => {
  let organizationId = '';
  let leaveTypeId = '';
  let user: User;
  let allocator: User;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-10T10:00:00Z'));
    organizationId = (await db.organization.create({ data: { name: RUN, slug: RUN } })).id;
    await db.holidayCalendar.create({ data: { organizationId, name: 'Synthétique', holidays: { create: saturdayMarkers([2026, 2027]) } } });
    const [personRole, allocRole] = await Promise.all([
      db.aclRole.create({ data: { organizationId, name: 'Personne', permissions: ['request.create.self', 'request.edit.self'] } }),
      db.aclRole.create({ data: { organizationId, name: 'Soldes', permissions: ['balance.allocate'] } }),
    ]);
    user = await db.user.create({ data: { organizationId, email: `${RUN}-user@test.local`, firstName: 'Léa', lastName: 'Exemple' } });
    allocator = await db.user.create({ data: { organizationId, email: `${RUN}-alloc@test.local`, firstName: 'Ada', lastName: 'Soldes' } });
    await db.userAclRole.createMany({ data: [{ userId: user.id, roleId: personRole.id }, { userId: allocator.id, roleId: allocRole.id }] });
    leaveTypeId = (await db.leaveType.create({ data: { organizationId, code: 'CP', label: 'Congés payés', requiresBalance: true } })).id;
    await db.leavePolicy.create({ data: { leaveTypeId, name: 'CP' } });
    await withSerializable(async (tx) => {
      const account = await ensureAccount(tx, user.id, leaveTypeId, 2026);
      await postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity: 25, effectiveDate: '2026-01-01' });
    });
  });
  afterAll(async () => {
    vi.useRealTimers();
    if (!organizationId) return;
    const inOrg = { organizationId };
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
    await db.leaveBalanceAccount.deleteMany({ where: { user: inOrg } });
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.leaveRequestEvent.deleteMany({ where: { request: inOrg } });
    await db.approvalStep.deleteMany({ where: { leaveRequest: inOrg } });
    await db.leaveRequest.deleteMany({ where: inOrg });
    await db.leavePolicy.deleteMany({ where: { leaveType: inOrg } });
    await db.leaveType.deleteMany({ where: inOrg });
    await db.userAclRole.deleteMany({ where: { user: inOrg } });
    await db.user.deleteMany({ where: inOrg });
    await db.aclRole.deleteMany({ where: inOrg });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: organizationId } });
  });

  const january = { startDate: '2027-01-11', endDate: '2027-01-15', startPart: 'FULL' as const, endPart: 'FULL' as const };

  it('la simulation et la soumission disent que les droits 2027 ne sont pas encore attribués', async () => {
    const simulation = await simulateRequest(user, { ...january, leaveTypeId });
    expect(simulation.balance).toMatchObject({ sufficient: false, message: expect.stringContaining('Les droits 2027 de ce type ne sont pas encore attribués') });
    const draft = await createRequest(user, { ...january, leaveTypeId });
    await expect(submitRequest(user, draft.id)).rejects.toMatchObject({ code: 'exercise_not_funded', status: 409, message: expect.stringContaining('Adressez-vous à l’administration') });
  });

  it('un refus sur un exercice alimenté garde le message de solde insuffisant', async () => {
    await withSerializable(async (tx) => {
      const account = await ensureAccount(tx, user.id, leaveTypeId, 2027);
      await postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity: 2, effectiveDate: '2027-01-01' });
    });
    expect((await simulateRequest(user, { ...january, leaveTypeId })).balance?.message).toBe('Solde insuffisant sur 2027.');
  });

  it('prévient à partir du 1er novembre ceux qui allouent les droits, une seule fois', async () => {
    const other = await db.leaveType.create({ data: { organizationId, code: 'RTT', label: 'RTT', requiresBalance: true } });
    expect((await notifyUnfundedNextExercise(organizationId, new Date('2026-10-31T10:00:00Z'))).sent).toBe(0);
    expect((await notifyUnfundedNextExercise(organizationId, new Date('2026-11-01T10:00:00Z'))).sent).toBe(1);
    expect((await notifyUnfundedNextExercise(organizationId, new Date('2026-11-02T10:00:00Z'))).sent).toBe(0);
    const notes = await db.notification.findMany({ where: { userId: allocator.id, type: 'exercise_not_funded' } });
    expect(notes).toEqual([expect.objectContaining({ title: 'Droits 2027 à attribuer', body: expect.stringContaining('« RTT »') })]);
    await db.leaveType.delete({ where: { id: other.id } });
  });
});
