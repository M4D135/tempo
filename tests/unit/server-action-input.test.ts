// Constat S6 : les arguments nus d'une action serveur sont validés en tête ;
// une valeur hors énumération ne change aucun état.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ decideRequest: vi.fn(), decideCancellation: vi.fn(), decideShortening: vi.fn(), decideBalanceAdjustmentRequest: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/server/auth', () => ({ requireUser: vi.fn(async () => ({ id: 'manager', organizationId: 'org' })) }));
vi.mock('@/server/services/leave-requests', () => ({ decideRequest: mocks.decideRequest, decideCancellation: mocks.decideCancellation }));
vi.mock('@/server/services/shortening', () => ({ decideShortening: mocks.decideShortening }));
vi.mock('@/server/services/balance-adjustments', () => ({ decideBalanceAdjustmentRequest: mocks.decideBalanceAdjustmentRequest }));

import { decideAction, decideBalanceAdjustmentAction, decideCancellationAction } from '@/app/(app)/validations/actions';

describe('validation des actions de décision', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuse une décision hors énumération sans appeler le service', async () => {
    await expect(decideAction('request-1', 1, 'nimporte-quoi' as never)).resolves.toEqual({ ok: false, error: expect.stringContaining('invalide') });
    expect(mocks.decideRequest).not.toHaveBeenCalled();
  });

  it('refuse un commentaire trop long, une version ou un booléen mal typés', async () => {
    await expect(decideAction('request-1', 1, 'request_changes', 'x'.repeat(2001))).resolves.toMatchObject({ ok: false });
    await expect(decideCancellationAction('request-1', '1' as never, true)).resolves.toMatchObject({ ok: false });
    await expect(decideBalanceAdjustmentAction('request-1', 1, 'approve', { toString: () => 'x' } as never)).resolves.toMatchObject({ ok: false });
    expect(mocks.decideRequest).not.toHaveBeenCalled();
    expect(mocks.decideCancellation).not.toHaveBeenCalled();
    expect(mocks.decideBalanceAdjustmentRequest).not.toHaveBeenCalled();
  });

  it('transmet les valeurs validées', async () => {
    await expect(decideAction('request-1', 3, 'approve', 'Bon séjour')).resolves.toEqual({ ok: true });
    expect(mocks.decideRequest).toHaveBeenCalledWith(expect.objectContaining({ id: 'manager' }), 'request-1', 3, 'approve', 'Bon séjour');
  });
});
