import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ refresh: vi.fn(), leave: vi.fn(), cancellation: vi.fn(), shortening: vi.fn(), balance: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: mocks.refresh }));
vi.mock('@/server/auth', () => ({ requireUser: async () => ({ id: 'manager', organizationId: 'org' }) }));
vi.mock('@/server/services/leave-requests', () => ({ decideRequest: mocks.leave, decideCancellation: mocks.cancellation }));
vi.mock('@/server/services/shortening', () => ({ decideShortening: mocks.shortening }));
vi.mock('@/server/services/balance-adjustments', () => ({ decideBalanceAdjustmentRequest: mocks.balance }));
import { decideAction, decideBalanceAdjustmentAction, decideCancellationAction, decideShorteningAction } from '@/app/(app)/validations/actions';
import { forbidden } from '@/server/services/errors';

describe('rafraîchissement cohérent après décision', () => {
  beforeEach(() => { vi.clearAllMocks(); for (const fn of [mocks.leave, mocks.cancellation, mocks.shortening, mocks.balance]) fn.mockResolvedValue(undefined); });
  it.each([
    ['pré-validation', () => decideAction('request', 2, 'approve')],
    ['modifications demandées', () => decideAction('request', 2, 'request_changes', 'Dates à revoir')],
    ['annulation', () => decideCancellationAction('request', 2, true)],
    ['raccourcissement', () => decideShorteningAction('request', 2, true)],
    ['correction de solde', () => decideBalanceAdjustmentAction('request', 2, 'approve')],
  ] as const)('rafraîchit accueil, pilotage et file pour %s', async (_name, invoke) => {
    expect(await invoke()).toEqual({ ok: true });
    for (const path of ['/accueil', '/pilotage', '/validations']) expect(mocks.refresh).toHaveBeenCalledWith(path);
  });
  it('ne rafraîchit pas en annonçant une réussite si le serveur refuse la décision', async () => {
    mocks.leave.mockRejectedValue(forbidden());
    expect(await decideAction('request', 2, 'approve')).toMatchObject({ ok: false });
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});
