import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SafeUser } from '@/server/auth';

const mocks = vi.hoisted(() => ({ features: vi.fn(), permissions: vi.fn(), requests: vi.fn(), handovers: vi.fn() }));
vi.mock('@/server/services/personal-features', () => ({ getPersonalFeatureState: mocks.features }));
vi.mock('@/server/db', () => ({ db: { leaveRequest: { findMany: mocks.requests } } }));
vi.mock('@/server/acl/engine', () => ({ getEffectivePermissions: mocks.permissions }));
vi.mock('@/server/services/handover', () => ({ listPendingHandoverActions: mocks.handovers }));
import { getPersonalActions } from '@/server/services/personal-actions';

const actor = { id: 'me', organizationId: 'my-org', timezone: 'Europe/Paris' } as SafeUser;

describe('actions personnelles depuis l’accueil', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.features.mockResolvedValue({ enabled: { leave_requests: true } });
    mocks.requests.mockResolvedValue([{ id: 'changes', startDate: '2027-02-01', endDate: '2027-02-02' }]);
    mocks.handovers.mockResolvedValue({ total: 0, items: [] });
  });

  it('borne les modifications à soi et son organisation, sans limite annuelle ni données privées', async () => {
    mocks.permissions.mockResolvedValue(new Set(['request.view.self', 'request.edit.self', 'request.create.self']));
    expect(await getPersonalActions(actor)).toMatchObject({ changesTotal: 1, canEdit: true });
    expect(mocks.requests).toHaveBeenCalledWith({
      where: { organizationId: 'my-org', userId: 'me', status: 'CHANGES_REQUESTED' },
      select: { id: true, startDate: true, endDate: true },
      orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
    });
  });

  it('garde les dossiers consultables sans proposer de resoumission quand les congés sont désactivés', async () => {
    mocks.permissions.mockResolvedValue(new Set(['request.edit.self', 'request.create.self']));
    mocks.features.mockResolvedValue({ enabled: { leave_requests: false } });
    expect(await getPersonalActions(actor)).toMatchObject({ changesTotal: 1, canEdit: false });
    expect(mocks.features).toHaveBeenCalledWith('my-org', 'me');
  });

  it('ne promet pas de resoumission sans les deux droits du parcours', async () => {
    for (const extra of ['request.create.self', 'request.edit.self']) {
      mocks.permissions.mockResolvedValue(new Set(['request.view.self', extra]));
      expect((await getPersonalActions(actor)).canEdit).toBe(false);
    }
  });

  it('permet au relais de répondre sans lui donner accès aux demandes', async () => {
    mocks.permissions.mockResolvedValue(new Set());
    mocks.requests.mockResolvedValue([]);
    mocks.handovers.mockResolvedValue({ total: 1, items: [{ id: 'relay', colleagueName: 'Collègue', startDate: '2026-09-07', endDate: '2026-09-08' }] });
    const result = await getPersonalActions(actor);
    expect(result.changes).toEqual([]);
    expect(result.changesTotal).toBe(0);
    expect(result.handovers.total).toBe(1);
    expect(mocks.requests).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId: 'my-org', userId: 'me', status: 'CHANGES_REQUESTED' },
    }));
    expect(mocks.handovers).toHaveBeenCalledWith(actor);
  });

  it('conserve la visibilité du propriétaire sans permission explicite de lecture de soi', async () => {
    mocks.permissions.mockResolvedValue(new Set(['request.edit.self', 'request.create.self']));
    expect(await getPersonalActions(actor)).toMatchObject({ changesTotal: 1, canEdit: true });
  });
});
