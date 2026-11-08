import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  freshPermissions: vi.fn(),
  activeUser: vi.fn(),
  teamFindFirst: vi.fn(),
  teamUpdate: vi.fn(),
  teamFindMany: vi.fn(),
  transaction: vi.fn(),
  audit: vi.fn(),
}));

const tx = {
  team: {
    findFirst: mocks.teamFindFirst,
    update: mocks.teamUpdate,
    findMany: mocks.teamFindMany,
  },
};

vi.mock('@/server/acl/engine', () => ({
  getFreshEffectivePermissions: mocks.freshPermissions,
}));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));
vi.mock('@/server/db', () => ({
  db: {
    user: { findFirst: mocks.activeUser },
    team: { findFirst: mocks.teamFindFirst },
    $transaction: mocks.transaction,
  },
}));

import {
  manageableTeamAvatarWhere,
  setTeamEmojiAvatar,
} from '@/server/services/team-avatars';

const actor = { id: 'manager-a', organizationId: 'org-a' };
const team = {
  id: 'team-a',
  name: 'Équipe A',
  color: '#111111',
  active: true,
  avatarKind: 'EMOJI' as const,
  avatarValue: '🌟',
  avatarZoom: 1,
  avatarOffsetX: 0,
  avatarOffsetY: 0,
};

describe('périmètre de personnalisation des équipes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.activeUser.mockResolvedValue({ id: actor.id });
    mocks.freshPermissions.mockResolvedValue(
      new Set(['coverage.rule.manage.assigned']),
    );
    mocks.transaction.mockImplementation(
      (callback: (client: typeof tx) => unknown) => callback(tx),
    );
    mocks.teamFindFirst.mockResolvedValue(team);
    mocks.teamUpdate.mockResolvedValue(team);
    mocks.audit.mockResolvedValue(undefined);
  });

  it('borne le manager à une équipe active assignée', async () => {
    await setTeamEmojiAvatar(actor, team.id, '🚀', {
      color: '#abcdef',
      zoom: 1.2,
      offsetX: 4,
      offsetY: -6,
    });

    expect(mocks.teamFindFirst).toHaveBeenCalledWith({
      where: manageableTeamAvatarWhere(actor, team.id, 'ASSIGNED'),
      select: expect.objectContaining({
        id: true,
        avatarKind: true,
        avatarValue: true,
      }),
    });
    expect(mocks.teamUpdate).toHaveBeenCalledWith({
      where: { id: team.id },
      data: expect.objectContaining({
        color: '#ABCDEF',
        avatarKind: 'EMOJI',
        avatarValue: '🚀',
        avatarZoom: 1.2,
        avatarOffsetX: 4,
        avatarOffsetY: -6,
      }),
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: actor.organizationId,
        actorId: actor.id,
        action: 'team.avatar.update',
        subjectType: 'team',
        subjectId: team.id,
      }),
      tx,
    );
  });

  it('donne à team.manage le tenant entier, jamais un autre tenant', async () => {
    mocks.freshPermissions.mockResolvedValue(new Set(['team.manage']));
    await setTeamEmojiAvatar(actor, team.id, '🧭', {
      color: '#123456',
      zoom: 1,
      offsetX: 0,
      offsetY: 0,
    });

    expect(mocks.teamFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: team.id,
        organizationId: actor.organizationId,
      },
    }));
  });

  it('refuse une équipe étrangère ou non assignée avant toute écriture', async () => {
    mocks.teamFindFirst.mockResolvedValue(null);
    await expect(setTeamEmojiAvatar(actor, 'team-other', '🚀', {
      color: '#123456',
      zoom: 1,
      offsetX: 0,
      offsetY: 0,
    })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(mocks.teamUpdate).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('exige aussi la permission opérationnelle', async () => {
    mocks.freshPermissions.mockResolvedValue(new Set());
    await expect(setTeamEmojiAvatar(actor, team.id, '🚀', {
      color: '#123456',
      zoom: 1,
      offsetX: 0,
      offsetY: 0,
    })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('refuse emoji, couleur et cadrage invalides sans effet', async () => {
    await expect(setTeamEmojiAvatar(actor, team.id, 'pas un emoji', {
      color: '#123456',
      zoom: 1,
      offsetX: 0,
      offsetY: 0,
    })).rejects.toMatchObject({ code: 'invalid_team_avatar_emoji' });
    await expect(setTeamEmojiAvatar(actor, team.id, '🚀', {
      color: 'red',
      zoom: 1,
      offsetX: 0,
      offsetY: 0,
    })).rejects.toMatchObject({ code: 'invalid_team_avatar_color' });
    await expect(setTeamEmojiAvatar(actor, team.id, '🚀', {
      color: '#123456',
      zoom: 4,
      offsetX: 0,
      offsetY: 0,
    })).rejects.toMatchObject({ code: 'invalid_team_avatar_framing' });
    expect(mocks.activeUser).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
