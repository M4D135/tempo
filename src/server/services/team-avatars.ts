import { mkdir, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { Prisma } from '@/generated/prisma/client';
import { ALL_AVATAR_EMOJIS } from '@/lib/avatar-library';
import type { SessionUser } from '@/server/auth';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { db } from '@/server/db';
import {
  AvatarFramingError,
  DEFAULT_AVATAR_FRAMING,
  normalizeAvatarEmoji,
  normalizeAvatarFraming,
  sniffAvatarImage,
  validateAvatarImageMetadata,
  type AvatarFraming,
} from '@/server/domain/avatar-framing';
import { randomDefaultTeamAvatar } from '@/server/default-team-avatar';
import { uploadsDir } from '@/server/uploads';
import { audit } from '@/server/services/audit';
import { DomainError, forbidden } from '@/server/services/errors';

type Tx = Prisma.TransactionClient;
type DbClient = typeof db | Tx;

export type TeamAvatarActor = Pick<SessionUser, 'id' | 'organizationId'>;
export type TeamAvatarResult = {
  id: string;
  name: string;
  color: string;
  active: boolean;
  avatarKind: 'EMOJI' | 'IMAGE';
  avatarValue: string | null;
  avatarZoom: number;
  avatarOffsetX: number;
  avatarOffsetY: number;
};

export type TeamAvatarUpdateInput = AvatarFraming & {
  color: string;
};

const MAX_SIZE = 5_000_000;
const TEAM_AVATAR_DIRECTORY = 'team-avatars';

type TeamAvatarAccess = 'ALL' | 'ASSIGNED';

function validColor(value: string): string {
  const color = value.trim().toUpperCase();
  if (!/^#[0-9A-F]{6}$/.test(color)) {
    throw new DomainError('invalid_team_avatar_color', 'Couleur invalide.');
  }
  return color;
}

function validFraming(input: {
  zoom?: unknown;
  offsetX?: unknown;
  offsetY?: unknown;
}): AvatarFraming {
  try {
    return normalizeAvatarFraming({
      zoom: input.zoom ?? DEFAULT_AVATAR_FRAMING.zoom,
      offsetX: input.offsetX ?? DEFAULT_AVATAR_FRAMING.offsetX,
      offsetY: input.offsetY ?? DEFAULT_AVATAR_FRAMING.offsetY,
    });
  } catch (error) {
    throw new DomainError(
      'invalid_team_avatar_framing',
      error instanceof AvatarFramingError ? error.message : 'Cadrage invalide.',
    );
  }
}

function validEmoji(value: string): string {
  try {
    const candidate = value.trim();
    return ALL_AVATAR_EMOJIS.has(candidate)
      ? candidate
      : normalizeAvatarEmoji(candidate);
  } catch (error) {
    throw new DomainError(
      'invalid_team_avatar_emoji',
      error instanceof AvatarFramingError ? error.message : 'Emoji invalide.',
    );
  }
}

async function requireTeamAvatarAccess(
  actor: TeamAvatarActor,
): Promise<TeamAvatarAccess> {
  const [permissions, activeActor] = await Promise.all([
    getFreshEffectivePermissions(actor.id),
    db.user.findFirst({
      where: {
        id: actor.id,
        organizationId: actor.organizationId,
        status: 'ACTIVE',
      },
      select: { id: true },
    }),
  ]);
  if (!activeActor || !permissions) {
    throw forbidden('Vous ne pouvez pas personnaliser cette équipe.');
  }
  if (permissions.has('team.manage')) return 'ALL';
  if (permissions.has('coverage.rule.manage.assigned')) return 'ASSIGNED';
  throw forbidden('Vous ne pouvez pas personnaliser cette équipe.');
}

export function manageableTeamAvatarWhere(
  actor: TeamAvatarActor,
  teamId: string,
  access: TeamAvatarAccess,
): Prisma.TeamWhereInput {
  return {
    id: teamId,
    organizationId: actor.organizationId,
    ...(access === 'ASSIGNED'
      ? {
          active: true,
          OR: [
            { managerId: actor.id },
            {
              ruleEditors: {
                some: {
                  userId: actor.id,
                  role: { in: ['OWNER', 'DEPUTY'] },
                },
              },
            },
          ],
        }
      : {}),
  };
}

const teamAvatarSelect = {
  id: true,
  name: true,
  color: true,
  active: true,
  avatarKind: true,
  avatarValue: true,
  avatarZoom: true,
  avatarOffsetX: true,
  avatarOffsetY: true,
} as const;

async function requireManageableTeamAvatar(
  client: DbClient,
  actor: TeamAvatarActor,
  teamId: string,
  access: TeamAvatarAccess,
): Promise<TeamAvatarResult> {
  const team = await client.team.findFirst({
    where: manageableTeamAvatarWhere(actor, teamId, access),
    select: teamAvatarSelect,
  });
  if (!team) {
    // Même réponse pour une équipe étrangère, absente ou hors périmètre.
    throw forbidden('Cette équipe ne fait pas partie de votre périmètre.');
  }
  return team;
}

export async function getManageableTeamAvatar(
  actor: TeamAvatarActor,
  teamId: string,
): Promise<TeamAvatarResult> {
  const access = await requireTeamAvatarAccess(actor);
  return requireManageableTeamAvatar(db, actor, teamId, access);
}

function previousImage(team: TeamAvatarResult): string | null {
  return team.avatarKind === 'IMAGE' ? team.avatarValue : null;
}

function safeStoredTeamAvatarPath(relativePath: string | null): string | null {
  if (!relativePath) return null;
  const normalized = path.posix.normalize(relativePath.replaceAll('\\', '/'));
  if (
    normalized.startsWith('../')
    || normalized.startsWith('/')
    || !normalized.startsWith(`${TEAM_AVATAR_DIRECTORY}/`)
  ) return null;
  const root = path.resolve(uploadsDir());
  const target = path.resolve(root, normalized);
  return target.startsWith(`${root}${path.sep}`) ? target : null;
}

async function removeStoredTeamAvatar(relativePath: string | null): Promise<void> {
  const target = safeStoredTeamAvatarPath(relativePath);
  if (!target) return;
  await rm(target, { force: true }).catch(() => {});
}

function auditFraming(framing: AvatarFraming) {
  return {
    zoom: framing.zoom,
    offsetX: framing.offsetX,
    offsetY: framing.offsetY,
  };
}

export async function setTeamEmojiAvatar(
  actor: TeamAvatarActor,
  teamId: string,
  emojiValue: string,
  input: TeamAvatarUpdateInput,
): Promise<void> {
  const emoji = validEmoji(emojiValue);
  const color = validColor(input.color);
  const framing = validFraming(input);
  const access = await requireTeamAvatarAccess(actor);
  const oldImage = await db.$transaction(async (tx) => {
    const team = await requireManageableTeamAvatar(tx, actor, teamId, access);
    await tx.team.update({
      where: { id: team.id },
      data: {
        color,
        avatarKind: 'EMOJI',
        avatarValue: emoji,
        avatarZoom: framing.zoom,
        avatarOffsetX: framing.offsetX,
        avatarOffsetY: framing.offsetY,
      },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'team.avatar.update',
      subjectType: 'team',
      subjectId: team.id,
      data: {
        kind: 'emoji',
        emoji,
        color,
        framing: auditFraming(framing),
      },
    }, tx);
    return previousImage(team);
  });
  await removeStoredTeamAvatar(oldImage);
}

export async function uploadTeamAvatar(
  actor: TeamAvatarActor,
  teamId: string,
  formData: FormData,
): Promise<void> {
  const file = formData.get('avatar');
  if (!(file instanceof File)) {
    throw new DomainError('missing_team_avatar_file', 'Aucun fichier reçu.');
  }
  if (file.size === 0) {
    throw new DomainError('empty_team_avatar_file', 'Fichier vide.');
  }
  if (file.size > MAX_SIZE) {
    throw new DomainError(
      'team_avatar_file_too_large',
      'Image trop lourde (5 Mo maximum).',
    );
  }
  const color = validColor(String(formData.get('color') ?? ''));
  const framing = validFraming({
    zoom: formData.get('zoom'),
    offsetX: formData.get('offsetX'),
    offsetY: formData.get('offsetY'),
  });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const extension = sniffAvatarImage(bytes);
  if (!extension) {
    throw new DomainError(
      'unsupported_team_avatar_file',
      'Format non pris en charge — PNG, JPEG, WebP ou GIF uniquement.',
    );
  }
  let metadata;
  try {
    metadata = validateAvatarImageMetadata(bytes, extension);
  } catch (error) {
    throw new DomainError(
      'invalid_team_avatar_file',
      error instanceof AvatarFramingError ? error.message : 'Image invalide.',
    );
  }

  const access = await requireTeamAvatarAccess(actor);
  await requireManageableTeamAvatar(db, actor, teamId, access);

  const relativePath = path.posix.join(
    TEAM_AVATAR_DIRECTORY,
    `${randomBytes(24).toString('hex')}${extension}`,
  );
  const fullPath = safeStoredTeamAvatarPath(relativePath);
  if (!fullPath) throw new Error('Chemin interne d’avatar équipe invalide.');
  await mkdir(path.dirname(fullPath), { recursive: true, mode: 0o700 });
  await writeFile(fullPath, bytes, { mode: 0o600 });

  let oldImage: string | null = null;
  try {
    oldImage = await db.$transaction(async (tx) => {
      const team = await requireManageableTeamAvatar(tx, actor, teamId, access);
      await tx.team.update({
        where: { id: team.id },
        data: {
          color,
          avatarKind: 'IMAGE',
          avatarValue: relativePath,
          avatarZoom: framing.zoom,
          avatarOffsetX: framing.offsetX,
          avatarOffsetY: framing.offsetY,
        },
      });
      await audit({
        organizationId: actor.organizationId,
        actorId: actor.id,
        action: 'team.avatar.update',
        subjectType: 'team',
        subjectId: team.id,
        data: {
          kind: metadata.frames > 1 ? 'animated_image' : 'image',
          width: metadata.width,
          height: metadata.height,
          frames: metadata.frames,
          color,
          framing: auditFraming(framing),
        },
      }, tx);
      return previousImage(team);
    });
  } catch (error) {
    await removeStoredTeamAvatar(relativePath);
    throw error;
  }
  await removeStoredTeamAvatar(oldImage);
}

export async function updateTeamAvatarFraming(
  actor: TeamAvatarActor,
  teamId: string,
  input: TeamAvatarUpdateInput,
): Promise<void> {
  const color = validColor(input.color);
  const framing = validFraming(input);
  const access = await requireTeamAvatarAccess(actor);
  await db.$transaction(async (tx) => {
    const team = await requireManageableTeamAvatar(tx, actor, teamId, access);
    await tx.team.update({
      where: { id: team.id },
      data: {
        color,
        avatarZoom: framing.zoom,
        avatarOffsetX: framing.offsetX,
        avatarOffsetY: framing.offsetY,
      },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'team.avatar.frame',
      subjectType: 'team',
      subjectId: team.id,
      data: {
        kind: team.avatarKind.toLowerCase(),
        color,
        framing: auditFraming(framing),
      },
    }, tx);
  });
}

export async function resetTeamAvatar(
  actor: TeamAvatarActor,
  teamId: string,
): Promise<string> {
  const access = await requireTeamAvatarAccess(actor);
  const reset = await db.$transaction(async (tx) => {
    const team = await requireManageableTeamAvatar(tx, actor, teamId, access);
    const usedAvatars = await tx.team.findMany({
      where: {
        organizationId: actor.organizationId,
        id: { not: team.id },
        avatarKind: 'EMOJI',
        avatarValue: { not: null },
      },
      select: { avatarValue: true },
    });
    const avatar = randomDefaultTeamAvatar(new Set(
      usedAvatars
        .map((candidate) => candidate.avatarValue)
        .filter((value): value is string => value !== null),
    ));
    await tx.team.update({
      where: { id: team.id },
      data: {
        ...avatar,
        avatarZoom: DEFAULT_AVATAR_FRAMING.zoom,
        avatarOffsetX: DEFAULT_AVATAR_FRAMING.offsetX,
        avatarOffsetY: DEFAULT_AVATAR_FRAMING.offsetY,
      },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'team.avatar.reset',
      subjectType: 'team',
      subjectId: team.id,
      data: { kind: 'emoji', emoji: avatar.avatarValue },
    }, tx);
    return {
      oldImage: previousImage(team),
      emoji: avatar.avatarValue,
    };
  });
  await removeStoredTeamAvatar(reset.oldImage);
  return reset.emoji;
}
