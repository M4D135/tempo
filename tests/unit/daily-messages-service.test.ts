import { beforeEach, describe, expect, it, vi } from 'vitest';
import { todayISO } from '@/lib/dates';
import { membershipOverlapsPeriodWhere } from '@/server/services/team-scope';

const mocks = vi.hoisted(() => ({
  freshPermissions: vi.fn(),
  activeUser: vi.fn(),
  organizationFindUnique: vi.fn(),
  organizationUpdate: vi.fn(),
  teamFindFirst: vi.fn(),
  teamFindMany: vi.fn(),
  messageFindFirst: vi.fn(),
  messageFindMany: vi.fn(),
  messageCreate: vi.fn(),
  messageUpdate: vi.fn(),
  messageDelete: vi.fn(),
  configFindUnique: vi.fn(),
  configFindMany: vi.fn(),
  configUpsert: vi.fn(),
  configUpdateMany: vi.fn(),
  transaction: vi.fn(),
  audit: vi.fn(),
  activeTeamIds: vi.fn(),
  featureState: vi.fn(),
  featureStates: vi.fn(),
  requireFeature: vi.fn(),
  legacyFeature: vi.fn(),
}));

const tx = {
  organization: {
    findUnique: mocks.organizationFindUnique,
    update: mocks.organizationUpdate,
  },
  team: {
    findFirst: mocks.teamFindFirst,
    findMany: mocks.teamFindMany,
  },
  dailyMessage: {
    findFirst: mocks.messageFindFirst,
    create: mocks.messageCreate,
    update: mocks.messageUpdate,
    delete: mocks.messageDelete,
  },
  dailyMessageConfig: {
    findUnique: mocks.configFindUnique,
    findMany: mocks.configFindMany,
    upsert: mocks.configUpsert,
    updateMany: mocks.configUpdateMany,
  },
};

vi.mock('@/server/acl/engine', () => ({
  getFreshEffectivePermissions: mocks.freshPermissions,
}));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));
vi.mock('@/server/services/feature-configuration', () => ({ getFeatureState: mocks.featureState, getFeatureStates: mocks.featureStates, requireFeatureEnabled: mocks.requireFeature, setLegacyFeatureEnabled: mocks.legacyFeature }));

beforeEach(() => {
  mocks.featureState.mockResolvedValue({ enabled: { daily_messages: true } });
  mocks.featureStates.mockImplementation(async (_org: string, ids: string[]) => ({ teams: Object.fromEntries(ids.map((id) => [id, { enabled: { daily_messages: true } }])) }));
  mocks.requireFeature.mockResolvedValue({ enabled: { daily_messages: true } });
  mocks.legacyFeature.mockImplementation(async (_actor: unknown, _key: string, enabled: boolean) => ({ features: [{ key: 'daily_messages', effective: enabled }] }));
});
vi.mock('@/server/services/team-scope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/services/team-scope')>();
  return {
    ...actual,
    listActiveTeamIdsForUserPeriod: mocks.activeTeamIds,
  };
});
vi.mock('@/server/db', () => ({
  db: {
    user: { findFirst: mocks.activeUser },
    organization: { findUnique: mocks.organizationFindUnique },
    team: {
      findFirst: mocks.teamFindFirst,
      findMany: mocks.teamFindMany,
    },
    dailyMessage: {
      findFirst: mocks.messageFindFirst,
      findMany: mocks.messageFindMany,
    },
    dailyMessageConfig: { findUnique: mocks.configFindUnique },
    $transaction: mocks.transaction,
  },
}));

import {
  broadcastDailyMessage,
  createDailyMessage,
  listDashboardDailyMessages,
  setDailyMessagesEnabled,
  updateDailyMessage,
  upsertDailyMessageConfig,
} from '@/server/services/daily-messages';

const actor = { id: 'manager-a', organizationId: 'org-a' };
const validMessage = {
  teamId: 'team-a',
  text: 'Message original',
  theme: 'Équipe',
  tone: 'Humour',
};

describe('périmètre serveur des messages du jour', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.activeUser.mockResolvedValue({ id: actor.id });
    mocks.freshPermissions.mockResolvedValue(new Set(['daily-message.manage.team']));
    mocks.transaction.mockImplementation(
      (callback: (client: typeof tx) => unknown) => callback(tx),
    );
    mocks.teamFindFirst.mockResolvedValue({ id: 'team-a', name: 'Équipe A' });
    mocks.messageCreate.mockResolvedValue({
      id: 'message-a',
      organizationId: 'org-a',
      createdById: actor.id,
      teamId: 'team-a',
      text: 'Message original',
      origin: null,
      culture: null,
      country: null,
      theme: 'Équipe',
      tone: 'Humour',
      active: true,
      author: null,
      source: null,
    });
    mocks.audit.mockResolvedValue(undefined);
  });

  it('borne le manager aux équipes dont il est réellement responsable', async () => {
    const today = todayISO();
    await createDailyMessage(actor, validMessage);
    expect(mocks.teamFindFirst).toHaveBeenCalledWith({
      where: {
        id: 'team-a',
        organizationId: 'org-a',
        active: true,
        OR: [
          { managerId: 'manager-a' },
          {
            ruleEditors: {
              some: {
                userId: 'manager-a',
                role: { in: ['OWNER', 'DEPUTY'] },
              },
            },
          },
          {
            memberships: {
              some: {
                userId: 'manager-a',
                ...membershipOverlapsPeriodWhere({ start: today, end: today }),
              },
            },
          },
        ],
      },
      select: { id: true, name: true },
    });
    expect(mocks.messageCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: 'org-a',
        createdById: 'manager-a',
        teamId: 'team-a',
      }),
    });
  });

  it('étend la gestion aux équipes où le manager est rattaché, pas seulement managées', async () => {
    // Un chef affecté à une équipe par rattachement (principale ou secondaire
    // active) doit pouvoir régler son bandeau comme il peut le lire.
    const listing = await import('@/server/services/daily-messages');
    const today = todayISO();
    mocks.organizationFindUnique.mockResolvedValue({ dailyMessagesEnabled: true });
    mocks.teamFindMany.mockResolvedValue([]);
    mocks.messageFindMany.mockResolvedValue([]);
    await listing.listDailyMessageManagement(actor);
    expect(mocks.teamFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        organizationId: 'org-a',
        active: true,
        OR: expect.arrayContaining([
          { managerId: 'manager-a' },
          {
            memberships: {
              some: {
                userId: 'manager-a',
                ...membershipOverlapsPeriodWhere({ start: today, end: today }),
              },
            },
          },
        ]),
      }),
    }));
  });

  it('interdit au manager le catalogue commun', async () => {
    await expect(createDailyMessage(actor, {
      ...validMessage,
      teamId: null,
    })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(mocks.messageCreate).not.toHaveBeenCalled();
  });

  it('donne à l’admin le périmètre tenant complet', async () => {
    mocks.freshPermissions.mockResolvedValue(new Set(['daily-message.manage.all']));
    await createDailyMessage(actor, { ...validMessage, teamId: 'team-b' });
    expect(mocks.teamFindFirst).toHaveBeenCalledWith({
      where: {
        id: 'team-b',
        organizationId: 'org-a',
        active: true,
      },
      select: { id: true, name: true },
    });
  });

  it('refuse une équipe étrangère avant toute écriture', async () => {
    mocks.teamFindFirst.mockResolvedValue(null);
    await expect(upsertDailyMessageConfig(actor, {
      teamId: 'team-other-tenant',
      enabled: true,
      label: 'Message du jour',
      mode: 'DAILY_RANDOM',
    })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(mocks.configUpsert).not.toHaveBeenCalled();
  });

  it('refuse de casser une sélection manuelle lors de la modification', async () => {
    mocks.messageFindFirst.mockResolvedValue({
      id: 'message-a',
      teamId: 'team-a',
      active: true,
    });
    mocks.configFindMany.mockResolvedValue([{
      teamId: 'team-a',
      team: { name: 'Équipe A' },
    }]);

    await expect(updateDailyMessage(actor, 'message-a', {
      ...validMessage,
      active: false,
    })).rejects.toMatchObject({
      code: 'daily_message_in_manual_use',
      status: 409,
    });
    await expect(updateDailyMessage(actor, 'message-a', {
      ...validMessage,
      teamId: 'team-b',
    })).rejects.toMatchObject({
      code: 'daily_message_team_in_manual_use',
      status: 409,
    });
    expect(mocks.messageUpdate).not.toHaveBeenCalled();
  });
});

describe('lecture des rattachements secondaires sans mélange', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.activeUser.mockResolvedValue({
      id: 'member',
      organization: { dailyMessagesEnabled: true },
    });
    mocks.freshPermissions.mockResolvedValue(new Set());
    mocks.activeTeamIds.mockResolvedValue(['team-a', 'team-b']);
    mocks.teamFindMany.mockResolvedValue([
      {
        id: 'team-a',
        name: 'Équipe A',
        color: '#111111',
        avatarKind: 'EMOJI',
        avatarValue: '🛰️',
        avatarZoom: 1.1,
        avatarOffsetX: 2,
        avatarOffsetY: -3,
        dailyMessageConfig: {
          label: 'A dit',
          enabled: true,
          mode: 'MANUAL',
          filterThemes: [],
          filterTones: [],
          filterOrigins: [],
          filterCultures: [],
          filterCountries: [],
          manualMessageId: 'message-a',
        },
      },
      {
        id: 'team-b',
        name: 'Équipe B',
        color: '#222222',
        avatarKind: 'IMAGE',
        avatarValue: 'team-avatars/team-b.webp',
        avatarZoom: 1.3,
        avatarOffsetX: -4,
        avatarOffsetY: 5,
        dailyMessageConfig: {
          label: null,
          enabled: true,
          mode: 'MANUAL',
          filterThemes: [],
          filterTones: [],
          filterOrigins: [],
          filterCultures: [],
          filterCountries: [],
          manualMessageId: 'message-b',
        },
      },
    ]);
    mocks.messageFindMany.mockResolvedValue([
      {
        id: 'message-a',
        teamId: 'team-a',
        text: 'Seulement A',
        origin: null,
        culture: null,
        country: null,
        theme: 'A',
        tone: 'Calme',
        active: true,
        author: null,
        source: null,
      },
      {
        id: 'message-b',
        teamId: 'team-b',
        text: 'Seulement B',
        origin: null,
        culture: null,
        country: null,
        theme: 'B',
        tone: 'Calme',
        active: true,
        author: null,
        source: null,
      },
    ]);
  });

  it('rend un bandeau identifié et une sélection propre à chaque équipe', async () => {
    const result = await listDashboardDailyMessages(
      { id: 'member', organizationId: 'org-a' },
      '2026-07-30',
    );
    expect(result).toEqual([
      {
        teamId: 'team-a',
        teamName: 'Équipe A',
        teamColor: '#111111',
        teamAvatar: {
          kind: 'EMOJI',
          value: '🛰️',
          zoom: 1.1,
          offsetX: 2,
          offsetY: -3,
        },
        label: 'A dit',
        appearance: {
          bgColor: null,
          textColor: null,
          fontFamily: 'SYSTEM',
          fontScale: 100,
          height: 'NORMAL',
        },
        message: { id: 'message-a', text: 'Seulement A' },
      },
      {
        teamId: 'team-b',
        teamName: 'Équipe B',
        teamColor: '#222222',
        teamAvatar: {
          kind: 'IMAGE',
          value: 'team-avatars/team-b.webp',
          zoom: 1.3,
          offsetX: -4,
          offsetY: 5,
        },
        label: null,
        appearance: {
          bgColor: null,
          textColor: null,
          fontFamily: 'SYSTEM',
          fontScale: 100,
          height: 'NORMAL',
        },
        message: { id: 'message-b', text: 'Seulement B' },
      },
    ]);
    expect(mocks.messageFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        organizationId: 'org-a',
        active: true,
        OR: [{ teamId: null }, { teamId: { in: ['team-a', 'team-b'] } }],
      },
    }));
  });

  it('ne lit aucune donnée de calendrier lorsque le module tenant est coupé', async () => {
    mocks.featureState.mockResolvedValue({ enabled: { daily_messages: false } });
    mocks.activeUser.mockResolvedValue({
      id: 'member',
      organization: { dailyMessagesEnabled: false },
    });

    await expect(listDashboardDailyMessages(
      { id: 'member', organizationId: 'org-a' },
      '2026-07-30',
    )).resolves.toEqual([]);

    expect(mocks.activeTeamIds).not.toHaveBeenCalled();
    expect(mocks.teamFindMany).not.toHaveBeenCalled();
    expect(mocks.messageFindMany).not.toHaveBeenCalled();
  });
});

describe('diffusion transactionnelle à toutes les équipes gérables', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.activeUser.mockResolvedValue({ id: actor.id });
    mocks.freshPermissions.mockResolvedValue(
      new Set(['daily-message.manage.team']),
    );
    mocks.transaction.mockImplementation(
      (callback: (client: typeof tx) => unknown) => callback(tx),
    );
    mocks.messageFindFirst.mockResolvedValue({
      id: 'shared-message',
      teamId: null,
      active: true,
    });
    mocks.teamFindMany.mockResolvedValue([
      { id: 'team-a', name: 'Équipe A' },
      { id: 'team-b', name: 'Équipe B' },
    ]);
    mocks.configUpsert.mockResolvedValue({});
    mocks.audit.mockResolvedValue(undefined);
  });

  it('borne un manager à ses équipes et configure le même choix manuel', async () => {
    await expect(
      broadcastDailyMessage(actor, 'shared-message'),
    ).resolves.toEqual({
      messageId: 'shared-message',
      teamIds: ['team-a', 'team-b'],
      count: 2,
    });

    expect(mocks.messageFindFirst).toHaveBeenCalledWith({
      where: {
        id: 'shared-message',
        organizationId: 'org-a',
      },
      select: {
        id: true,
        teamId: true,
        active: true,
      },
    });
    expect(mocks.teamFindMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-a',
        active: true,
        OR: [
          { managerId: 'manager-a' },
          {
            ruleEditors: {
              some: {
                userId: 'manager-a',
                role: { in: ['OWNER', 'DEPUTY'] },
              },
            },
          },
          {
            memberships: {
              some: {
                userId: 'manager-a',
                ...membershipOverlapsPeriodWhere({
                  start: todayISO(),
                  end: todayISO(),
                }),
              },
            },
          },
        ],
      },
      orderBy: [{ name: 'asc' }],
      select: { id: true, name: true },
    });
    expect(mocks.configUpsert).toHaveBeenCalledTimes(2);
    expect(mocks.configUpsert).toHaveBeenCalledWith({
      where: { teamId: 'team-a' },
      create: {
        organizationId: 'org-a',
        teamId: 'team-a',
        enabled: true,
        label: null,
        mode: 'MANUAL',
        manualMessageId: 'shared-message',
      },
      update: {
        enabled: true,
        mode: 'MANUAL',
        manualMessageId: 'shared-message',
      },
    });
    expect(mocks.audit).toHaveBeenCalledWith({
      organizationId: 'org-a',
      actorId: 'manager-a',
      action: 'daily_message.broadcast',
      subjectType: 'daily_message',
      subjectId: 'shared-message',
      data: {
        targetTeamIds: ['team-a', 'team-b'],
        targetTeamCount: 2,
      },
    }, tx);
  });

  it('donne à l’administration toutes les équipes actives du tenant', async () => {
    mocks.freshPermissions.mockResolvedValue(
      new Set(['daily-message.manage.all']),
    );

    await broadcastDailyMessage(actor, 'shared-message');

    expect(mocks.teamFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        organizationId: 'org-a',
        active: true,
      },
    }));
  });

  it('refuse un message propre à une équipe avant toute configuration', async () => {
    mocks.messageFindFirst.mockResolvedValue({
      id: 'team-message',
      teamId: 'team-a',
      active: true,
    });

    await expect(
      broadcastDailyMessage(actor, 'team-message'),
    ).rejects.toMatchObject({
      code: 'daily_message_broadcast_requires_shared',
      status: 422,
    });

    expect(mocks.teamFindMany).not.toHaveBeenCalled();
    expect(mocks.configUpsert).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});

describe('interrupteur tenant des messages du jour', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.activeUser.mockResolvedValue({ id: actor.id });
    mocks.freshPermissions.mockResolvedValue(
      new Set(['daily-message.manage.all']),
    );
    mocks.transaction.mockImplementation(
      (callback: (client: typeof tx) => unknown) => callback(tx),
    );
    mocks.organizationFindUnique.mockResolvedValue({
      id: 'org-a',
      dailyMessagesEnabled: false,
    });
    mocks.organizationUpdate.mockResolvedValue({
      id: 'org-a',
      dailyMessagesEnabled: true,
    });
    mocks.audit.mockResolvedValue(undefined);
  });

  it('réserve l’interrupteur à l’administration système', async () => {
    mocks.freshPermissions.mockResolvedValue(
      new Set(['daily-message.manage.team']),
    );

    await expect(
      setDailyMessagesEnabled(actor, true),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });

    expect(mocks.organizationFindUnique).not.toHaveBeenCalled();
    expect(mocks.organizationUpdate).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('confie l’activation et son audit à l’autorité commune sans toucher au catalogue', async () => {
    await expect(setDailyMessagesEnabled(actor, true)).resolves.toEqual({
      id: 'org-a',
      dailyMessagesEnabled: true,
    });

    expect(mocks.legacyFeature).toHaveBeenCalledWith(actor, 'daily_messages', true);
    expect(mocks.messageUpdate).not.toHaveBeenCalled();
    expect(mocks.messageDelete).not.toHaveBeenCalled();
    expect(mocks.organizationUpdate).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('ne produit pas un deuxième audit en dehors du service de configuration', async () => {
    mocks.organizationFindUnique.mockResolvedValue({
      id: 'org-a',
      dailyMessagesEnabled: true,
    });

    await expect(setDailyMessagesEnabled(actor, true)).resolves.toEqual({
      id: 'org-a',
      dailyMessagesEnabled: true,
    });

    expect(mocks.organizationUpdate).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
