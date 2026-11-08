// Constat D1 (revue B) : la fiche /validations/[id] affichait « Solde disponible
// / Dont réservé » à tout lecteur de la demande, y compris un simple porteur de
// request.record.team. Le solde n'est plus même chargé côté serveur quand le
// lecteur n'y a pas droit (titulaire, administration des soldes, ou approbateur
// de cette personne).
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';

const mocks = vi.hoisted(() => ({ user: null as unknown, balancesCalls: 0 }));
vi.mock('@/server/auth', () => ({ requirePageUser: async () => mocks.user, requireUser: async () => mocks.user }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
  headers: async () => new Headers(),
}));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NOT_FOUND'); },
  redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); },
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/validations',
}));
vi.mock('@/server/services/balances', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/services/balances')>();
  return {
    ...actual,
    getBalances: async (...args: Parameters<typeof actual.getBalances>) => {
      mocks.balancesCalls += 1;
      return actual.getBalances(...args);
    },
  };
});

import ApprovalDetailPage from '@/app/(app)/validations/[id]/page';
import { canReadRequestBalance, recordTeamAbsence } from '@/server/services/leave-requests';
import { ensureAccount, postTransaction } from '@/server/services/balances';
import { withSerializable } from '@/server/services/transactions';
import { saturdayMarkers, yearsAroundToday } from '../helpers/holiday-years';

const RUN = `valbalance-${Date.now()}`;
const FULL = 'FULL' as const;
const DAY = '2026-11-10';

async function safe(user: User) {
  const { passwordHash: _ignored, ...rest } = user;
  void _ignored;
  return rest;
}

async function renderAs(viewer: User, requestId: string) {
  mocks.user = await safe(viewer);
  mocks.balancesCalls = 0;
  const element = await ApprovalDetailPage({ params: Promise.resolve({ id: requestId }) });
  const html = renderToStaticMarkup(element);
  return { html, balancesCalls: mocks.balancesCalls };
}

describe.skipIf(!process.env.DATABASE_URL)('solde sur la fiche de pré-validation', () => {
  let organizationId = '';
  let target: User;
  let recorder: User;
  let scopeManager: User;
  let outsider: User;
  let paidLeaveId = '';
  let requestId = '';

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: RUN, slug: RUN } })).id;
    await db.holidayCalendar.create({ data: { organizationId, name: `${RUN} calendrier`, holidays: { create: saturdayMarkers(yearsAroundToday()) } } });
    const recorderRole = await db.aclRole.create({ data: { organizationId, name: `${RUN}-recorder`, permissions: ['request.record.team', 'request.approve.any', 'request.create.self', 'request.edit.self'] } });
    const recordOnlyRole = await db.aclRole.create({ data: { organizationId, name: `${RUN}-record-only`, permissions: ['request.record.team'] } });
    const person = (key: string, data: { managerId?: string } = {}) => db.user.create({ data: { organizationId, email: `${RUN}-${key}@test.local`, firstName: key, lastName: 'Test', ...data } });
    recorder = await person('recorder');
    scopeManager = await person('scope-manager');
    target = await person('target', { managerId: scopeManager.id });
    outsider = await person('outsider');
    await db.userAclRole.createMany({ data: [
      { userId: recorder.id, roleId: recorderRole.id },
      { userId: scopeManager.id, roleId: recordOnlyRole.id },
    ] });
    paidLeaveId = (await db.leaveType.create({ data: { organizationId, code: 'CP', label: 'Congés payés', requiresBalance: true } })).id;
    await withSerializable(async (tx) => {
      const account = await ensureAccount(tx, target.id, paidLeaveId, 2026);
      await postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity: 12, effectiveDate: account.periodStart, reason: 'Allocation de test' });
    });
    const recorded = await recordTeamAbsence(recorder, { targetUserId: target.id, leaveTypeId: paidLeaveId, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    requestId = recorded.request.id;
  });

  afterAll(async () => {
    if (!organizationId) return;
    const inOrg = { organizationId };
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
    await db.leaveBalanceAccount.deleteMany({ where: { user: inOrg } });
    await db.emailOutbox.deleteMany({ where: inOrg });
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.leaveRequestEvent.deleteMany({ where: { request: inOrg } });
    await db.approvalStep.deleteMany({ where: { leaveRequest: inOrg } });
    await db.leaveRequest.deleteMany({ where: inOrg });
    await db.leavePolicy.deleteMany({ where: { leaveType: inOrg } });
    await db.leaveType.deleteMany({ where: inOrg });
    await db.userAclRole.deleteMany({ where: { user: inOrg } });
    await db.aclRole.deleteMany({ where: inOrg });
    await db.user.updateMany({ where: inOrg, data: { managerId: null } });
    await db.user.deleteMany({ where: inOrg });
    await db.holiday.deleteMany({ where: { holidayCalendar: inOrg } });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.deleteMany({ where: { id: organizationId } });
  });

  it('ne charge ni n affiche le solde pour un simple porteur de request.record.team', async () => {
    const { html, balancesCalls } = await renderAs(scopeManager, requestId);
    expect(html).toContain('Congés payés');
    expect(html).not.toContain('Solde disponible');
    expect(html).not.toContain('Dont réservé');
    expect(balancesCalls).toBe(0);
    expect(await canReadRequestBalance(scopeManager, { id: requestId, userId: target.id, organizationId, startDate: DAY, endDate: DAY })).toBe(false);
  });

  it('affiche le solde a son titulaire', async () => {
    const { html, balancesCalls } = await renderAs(target, requestId);
    expect(html).toContain('Solde disponible');
    expect(html).toContain('Dont réservé');
    expect(balancesCalls).toBeGreaterThan(0);
    expect(await canReadRequestBalance(target, { id: requestId, userId: target.id, organizationId, startDate: DAY, endDate: DAY })).toBe(true);
  });

  it('refuse le solde a un lecteur hors organisation comme a un tiers sans droit', async () => {
    const foreign = await db.organization.create({ data: { name: `${RUN}-foreign`, slug: `${RUN}-foreign` } });
    const foreignUser = await db.user.create({ data: { organizationId: foreign.id, email: `${RUN}-foreign@test.local`, firstName: 'Etranger', lastName: 'Test' } });
    expect(await canReadRequestBalance(foreignUser, { id: requestId, userId: target.id, organizationId, startDate: DAY, endDate: DAY })).toBe(false);
    expect(await canReadRequestBalance(outsider, { id: requestId, userId: target.id, organizationId, startDate: DAY, endDate: DAY })).toBe(false);
    await db.user.deleteMany({ where: { organizationId: foreign.id } });
    await db.organization.deleteMany({ where: { id: foreign.id } });
  });
});
