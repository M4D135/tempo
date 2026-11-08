import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  freshPermissions: vi.fn(),
  userFindFirst: vi.fn(),
  userFindUnique: vi.fn(),
  userFindMany: vi.fn(),
  teamFindFirst: vi.fn(),
  teamUpdateMany: vi.fn(),
  teamFindMany: vi.fn(),
  ruleEditorFindMany: vi.fn(),
  transferFindFirst: vi.fn(),
  transferFindMany: vi.fn(),
  transferCreate: vi.fn(),
  transferUpdate: vi.fn(),
  transferUpdateMany: vi.fn(),
  transaction: vi.fn(),
  notify: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@/server/db', () => ({
  db: {
    user: {
      findFirst: mocks.userFindFirst,
      findUnique: mocks.userFindUnique,
      findMany: mocks.userFindMany,
    },
    team: {
      findFirst: mocks.teamFindFirst,
      findMany: mocks.teamFindMany,
      updateMany: mocks.teamUpdateMany,
    },
    teamRuleEditor: { findMany: mocks.ruleEditorFindMany },
    teamResponsibilityRequest: {
      findFirst: mocks.transferFindFirst,
      findMany: mocks.transferFindMany,
      create: mocks.transferCreate,
      update: mocks.transferUpdate,
      updateMany: mocks.transferUpdateMany,
    },
    $transaction: mocks.transaction,
  },
}));

vi.mock('@/server/acl/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/acl/engine')>();
  return {
    ...actual,
    getFreshEffectivePermissions: mocks.freshPermissions,
    checkPermission: vi.fn(async () => true),
  };
});

vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));
vi.mock('@/server/services/notify', () => ({ notify: mocks.notify }));

import {
  claimTeam,
  decideTeamTransfer,
  proposeTeamTransfer,
  releaseTeam,
} from '@/server/services/team-assignment';

const actor = { id: 'manager-a', organizationId: 'org-a' };
const managerPerms = new Set(['team.assign.self']);

describe('gestion managers ↔ équipes cloisonnée', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.freshPermissions.mockResolvedValue(managerPerms);
    mocks.userFindFirst.mockResolvedValue({ id: actor.id });
    mocks.userFindUnique.mockResolvedValue({
      id: actor.id,
      firstName: 'Alex',
      lastName: 'Martin',
    });
    mocks.audit.mockResolvedValue(undefined);
    mocks.notify.mockResolvedValue(undefined);
  });

  it('permet de prendre une équipe orpheline, jamais celle d’un autre manager', async () => {
    mocks.teamUpdateMany.mockResolvedValueOnce({ count: 1 });
    await claimTeam(actor, 'team-orphan');
    expect(mocks.teamUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: 'team-orphan',
        organizationId: 'org-a',
        managerId: null,
      }),
      data: { managerId: 'manager-a' },
    }));

    mocks.teamUpdateMany.mockResolvedValueOnce({ count: 0 });
    mocks.teamFindFirst.mockResolvedValueOnce({ managerId: 'manager-b', active: true });
    await expect(claimTeam(actor, 'team-taken'))
      .rejects.toMatchObject({ code: 'team_already_managed' });
  });

  it('rend une équipe et annule les cessions en attente la concernant', async () => {
    mocks.teamUpdateMany.mockResolvedValueOnce({ count: 1 });
    mocks.transferUpdateMany.mockResolvedValueOnce({ count: 0 });
    await releaseTeam(actor, 'team-a');
    expect(mocks.transferUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { teamId: 'team-a', status: 'PENDING' },
    }));
  });

  it('refuse une cession vers soi-même ou hors de son périmètre', async () => {
    await expect(proposeTeamTransfer(actor, {
      teamId: 'team-a',
      toManagerId: 'manager-a',
    })).rejects.toMatchObject({ code: 'transfer_to_self' });

    mocks.teamFindFirst.mockResolvedValueOnce(null);
    await expect(proposeTeamTransfer(actor, {
      teamId: 'team-foreign',
      toManagerId: 'manager-b',
    })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
  });

  it('propose une cession à un manager éligible et le notifie', async () => {
    mocks.teamFindFirst.mockResolvedValueOnce({ id: 'team-a', name: 'Équipe A' });
    mocks.userFindFirst.mockImplementation(async ({ where }: { where?: { id?: string } }) => {
      if (where?.id === 'manager-b') {
        return { id: 'manager-b', firstName: 'Brice', lastName: 'Dubois' };
      }
      return { id: actor.id };
    });
    mocks.transferFindFirst.mockResolvedValueOnce(null);
    mocks.transferCreate.mockResolvedValueOnce({ id: 'transfer-1' });

    await proposeTeamTransfer(actor, {
      teamId: 'team-a',
      toManagerId: 'manager-b',
      message: 'Départ prévu',
    });

    expect(mocks.transferCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        organizationId: 'org-a',
        teamId: 'team-a',
        fromManagerId: 'manager-a',
        toManagerId: 'manager-b',
        message: 'Départ prévu',
      }),
    }));
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'manager-b',
      type: 'team_transfer_requested',
    }));
  });

  it('accepte la cession seulement si le cédant est toujours responsable', async () => {
    const tx = {
      teamResponsibilityRequest: {
        findFirst: mocks.transferFindFirst,
        update: mocks.transferUpdate,
        updateMany: mocks.transferUpdateMany,
      },
      team: { updateMany: mocks.teamUpdateMany },
      user: { findUnique: mocks.userFindUnique },
    };
    mocks.transaction.mockImplementation(
      (callback: (client: typeof tx) => unknown) => callback(tx),
    );
    mocks.transferFindFirst.mockResolvedValueOnce({
      id: 'transfer-1',
      teamId: 'team-a',
      fromManagerId: 'manager-c',
      status: 'PENDING',
      team: { id: 'team-a', name: 'Équipe A', active: true },
    });
    mocks.teamUpdateMany.mockResolvedValueOnce({ count: 1 });
    mocks.transferUpdate.mockResolvedValueOnce({});
    mocks.transferUpdateMany.mockResolvedValueOnce({ count: 0 });

    const outcome = await decideTeamTransfer(actor, 'transfer-1', true);
    expect(outcome).toEqual({ accepted: true });
    expect(mocks.teamUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'team-a', managerId: 'manager-c' },
      data: { managerId: 'manager-a' },
    }));

    // Entre-temps, l'équipe a changé de main : la cession expire.
    mocks.transferFindFirst.mockResolvedValueOnce({
      id: 'transfer-2',
      teamId: 'team-a',
      fromManagerId: 'manager-c',
      status: 'PENDING',
      team: { id: 'team-a', name: 'Équipe A', active: true },
    });
    mocks.teamUpdateMany.mockResolvedValueOnce({ count: 0 });
    mocks.transferUpdate.mockResolvedValueOnce({});
    await expect(decideTeamTransfer(actor, 'transfer-2', true))
      .rejects.toMatchObject({ code: 'transfer_stale' });
  });

  it('refuse une cession déjà traitée', async () => {
    const tx = {
      teamResponsibilityRequest: {
        findFirst: mocks.transferFindFirst,
        update: mocks.transferUpdate,
        updateMany: mocks.transferUpdateMany,
      },
      team: { updateMany: mocks.teamUpdateMany },
      user: { findUnique: mocks.userFindUnique },
    };
    mocks.transaction.mockImplementation(
      (callback: (client: typeof tx) => unknown) => callback(tx),
    );
    mocks.transferFindFirst.mockResolvedValueOnce({
      id: 'transfer-old',
      teamId: 'team-a',
      fromManagerId: 'manager-c',
      status: 'DECLINED',
      team: { id: 'team-a', name: 'Équipe A', active: true },
    });
    await expect(decideTeamTransfer(actor, 'transfer-old', true))
      .rejects.toMatchObject({ code: 'transfer_already_decided' });
  });
});
