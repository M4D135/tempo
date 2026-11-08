import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SafeUser } from '@/server/auth';
import type { Permission } from '@/server/acl/permissions';

const mocks = vi.hoisted(() => ({ approvals: vi.fn(), balances: vi.fn() }));
vi.mock('@/server/services/approval-inbox', () => ({ listActionableApprovalSteps: mocks.approvals }));
vi.mock('@/server/services/balance-adjustments', () => ({ listActionableBalanceAdjustments: mocks.balances }));
import { getDecisionInbox } from '@/server/services/decision-inbox';

const actor = { id: 'manager', organizationId: 'org-a', timezone: 'Europe/Paris' } as SafeUser;
const person = { id: 'person', firstName: 'Léa', lastName: 'Test', email: 'private@example.test' };
const perms = (...values: Permission[]) => new Set(values);
function request(id: string, status: string) {
  return { delegatedFromUserId: null, leaveRequest: {
    id, status, user: person, leaveType: { label: 'Congé' }, startDate: '2026-09-08', endDate: '2026-09-10', chargedQuantity: 3,
    submittedAt: new Date('2026-08-01T10:00:00Z'), createdAt: new Date('2026-07-01T10:00:00Z'), events: [], privateReason: 'MOTIF_PRIVÉ',
  } };
}

describe('file partagée et projection autorisée', () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.approvals.mockResolvedValue([]); mocks.balances.mockResolvedValue([]); });
  it('ne charge aucun type de décision sans les droits associés', async () => {
    expect(await getDecisionInbox(actor, perms('calendar.view.team'), '2026-09-07')).toEqual({ items: [], total: 0, urgent: 0, counts: { leave: 0, cancellation: 0, shortening: 0, balance: 0 } });
    expect(mocks.approvals).not.toHaveBeenCalled();
    expect(mocks.balances).not.toHaveBeenCalled();
  });
  it.each([['request.approve.team', false], ['request.approve.any', true]] as const)('transmet le tenant et le périmètre %s au service existant', async (permission, any) => {
    await getDecisionInbox(actor, perms(permission), '2026-09-07');
    expect(mocks.approvals).toHaveBeenCalledWith(actor, any);
    expect(mocks.balances).not.toHaveBeenCalled();
  });
  it('réunit les quatre types et dérive tous les compteurs des lignes réellement présentes', async () => {
    mocks.approvals.mockResolvedValue([request('leave', 'PENDING'), request('cancel', 'CANCELLATION_PENDING'), request('shorten', 'SHORTEN_PENDING')]);
    mocks.balances.mockResolvedValue([{ id: 'adjust', requester: person, leaveType: { label: 'CP' }, effectiveDate: '2026-09-07', quantity: -0.5,
      createdAt: new Date('2026-09-01T12:00:00Z'), delegatedFromUserId: 'initial-manager', reason: 'RAISON_PRIVÉE' }]);
    const data = await getDecisionInbox(actor, perms('request.approve.team', 'balance.adjustment.approve.team'), '2026-09-07');
    expect(data.total).toBe(data.items.length);
    expect(data.counts).toEqual({ leave: 1, cancellation: 1, shortening: 1, balance: 1 });
    expect(data.urgent).toBe(4);
    expect(data.items[0]).toMatchObject({ id: 'balance:adjust', href: '/validations/ajustements/adjust', quantity: -0.5, delegated: true });
    expect(mocks.balances).toHaveBeenCalledWith(actor);
    expect(JSON.stringify(data)).not.toMatch(/PRIVÉ|private@example|privateReason|requesterId|approverUserId/);
  });
  it('utilise la date de la nouvelle annulation ou du raccourcissement pour son ancienneté', async () => {
    const oldLeave = request('cancel', 'CANCELLATION_PENDING');
    mocks.approvals.mockResolvedValue([{ ...oldLeave, leaveRequest: { ...oldLeave.leaveRequest, events: [{ createdAt: new Date('2026-09-06T09:00:00Z') }] } }]);
    const data = await getDecisionInbox(actor, perms('request.approve.team'), '2026-09-07');
    expect(data.items[0].requestedAt).toBe('2026-09-06T09:00:00.000Z');
  });
  it('rend une correction sans demander le droit d’approuver les congés', async () => {
    mocks.balances.mockResolvedValue([{ id: 'adjust', requester: person, leaveType: { label: 'CP' }, effectiveDate: '2026-10-01', quantity: 1,
      createdAt: new Date('2026-09-01T12:00:00Z'), delegatedFromUserId: null }]);
    const data = await getDecisionInbox(actor, perms('balance.adjustment.approve.team'), '2026-09-07');
    expect(data.total).toBe(1);
    expect(data.urgent).toBe(0);
    expect(mocks.approvals).not.toHaveBeenCalled();
  });
});
