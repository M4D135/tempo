import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ request: vi.fn(), handover: vi.fn(), permission: vi.fn() }));
vi.mock('@/server/auth', () => ({ requirePageUser: async () => ({ id: 'manager', organizationId: 'org', timezone: 'Europe/Paris' }) }));
vi.mock('@/server/services/leave-requests', () => ({ getRequestOr404: mocks.request }));
vi.mock('@/server/services/handover', () => ({ getRequestHandover: mocks.handover }));
vi.mock('@/server/acl/engine', () => ({ checkPermission: mocks.permission }));
vi.mock('@/server/services/coverage-loader', () => ({ simulateForUser: async () => null }));
vi.mock('@/server/services/balances', () => ({ getBalances: async () => [] }));
vi.mock('@/app/(app)/validations/[id]/decision-panel', () => ({ DecisionPanel: () => null }));
import ApprovalDetailPage from '@/app/(app)/validations/[id]/page';
import { HandoverState } from '@/components/handover-state';
import { DecisionPanel } from '@/app/(app)/validations/[id]/decision-panel';

function find(tree: ReactNode, predicate: (node: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>> | undefined {
  let found: ReactElement<Record<string, unknown>> | undefined;
  Children.forEach(tree, (child) => {
    if (found || !isValidElement<Record<string, unknown>>(child)) return;
    found = predicate(child) ? child : find(child.props.children as ReactNode, predicate);
  });
  return found;
}
const person = { id: 'owner', firstName: 'Léa', lastName: 'Test', displayName: null };

describe('consentement réel du relais dans la décision', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.request.mockResolvedValue({ id: 'request', userId: 'owner', user: person, status: 'PENDING', version: 2,
      leaveType: { label: 'Congé', requiresBalance: false }, startDate: '2026-09-08', endDate: '2026-09-10', chargedQuantity: 3,
      backupUser: { ...person, id: 'backup', firstName: 'Hugo' }, events: [],
      approvalSteps: [{ status: 'PENDING', requestVersion: 2, sequence: 1, approverUserId: 'manager', approver: { firstName: 'Nicolas' } }],
    });
    mocks.permission.mockImplementation(async (_id: string, permission: string) => permission === 'request.approve.team');
    mocks.handover.mockResolvedValue({ status: 'NOT_REQUESTED', backupName: 'Hugo Test' });
  });

  it.each([
    ['NOT_REQUESTED', 'Confirmation non demandée'], ['REQUESTED', 'En attente de réponse'],
    ['ACCEPTED', 'Relais confirmé'], ['DECLINED', 'Relais décliné'], ['INVALIDATED', 'Confirmation à renouveler'],
  ] as const)('rend %s avec le vrai état fourni par le service', async (status, label) => {
    mocks.handover.mockResolvedValue({ status, backupName: 'Hugo Test' });
    const page = await ApprovalDetailPage({ params: Promise.resolve({ id: 'request' }) });
    const badge = find(page, (node) => node.type === HandoverState);
    expect(badge?.props.status).toBe(status);
    const panel = find(page, (node) => node.props['aria-label'] === 'Confirmation du relais');
    const html = renderToStaticMarkup(panel!);
    expect(html).toContain(label);
    if (status !== 'ACCEPTED') expect(html).not.toContain('Relais confirmé');
    expect(mocks.handover).toHaveBeenCalledWith(expect.objectContaining({ id: 'manager', organizationId: 'org' }), 'request');
  });
  it('ne propose plus de décision à un approbateur affecté dont le droit a été retiré', async () => {
    mocks.permission.mockResolvedValue(false);
    const page = await ApprovalDetailPage({ params: Promise.resolve({ id: 'request' }) });
    expect(find(page, (node) => node.type === DecisionPanel)).toBeUndefined();
  });
  it('garde la décision pour l’approbateur affecté disposant du droit effectif', async () => {
    const page = await ApprovalDetailPage({ params: Promise.resolve({ id: 'request' }) });
    expect(find(page, (node) => node.type === DecisionPanel)?.props).toMatchObject({ requestId: 'request', version: 2, mode: 'approval' });
  });
});
