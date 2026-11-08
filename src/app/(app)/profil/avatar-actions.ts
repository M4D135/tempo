'use server';

import { z } from 'zod';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { db } from '@/server/db';
import { requireUser } from '@/server/auth';
import { uploadsDir } from '@/server/uploads';
import { audit } from '@/server/services/audit';
import { removeStoredAvatarImage } from '@/server/services/stored-avatar';
import { ALL_AVATAR_EMOJIS } from '@/lib/avatar-library';
import type { Prisma } from '@/generated/prisma/client';
import {
  AvatarFramingError,
  DEFAULT_AVATAR_FRAMING,
  normalizeAvatarEmoji,
  normalizeAvatarFraming,
  sniffAvatarImage,
  validateAvatarImageMetadata,
  type AvatarFraming,
} from '@/server/domain/avatar-framing';

export type AvatarResult = { ok: true } | { ok: false; error: string };

const MAX_SIZE = 5_000_000;
type Tx = Prisma.TransactionClient;

// Constat S6 : arguments nus validés en tête, avant toute lecture.
const framingShape = z.object({ zoom: z.unknown(), offsetX: z.unknown(), offsetY: z.unknown() }).partial();
const emojiAvatarInput = z.object({ emojiValue: z.string().max(64), color: z.string().max(7), framingInput: framingShape.optional() });
const framingUpdateInput = framingShape.extend({ color: z.string().max(7) });

function framingResult(input: {
  zoom?: unknown;
  offsetX?: unknown;
  offsetY?: unknown;
}): AvatarFraming | AvatarResult {
  try {
    return normalizeAvatarFraming({
      zoom: input.zoom ?? DEFAULT_AVATAR_FRAMING.zoom,
      offsetX: input.offsetX ?? DEFAULT_AVATAR_FRAMING.offsetX,
      offsetY: input.offsetY ?? DEFAULT_AVATAR_FRAMING.offsetY,
    });
  } catch (error) {
    return {
      ok: false,
      error: error instanceof AvatarFramingError
        ? error.message
        : 'Cadrage invalide.',
    };
  }
}

async function currentAvatarImage(
  tx: Tx,
  user: { id: string; organizationId: string },
): Promise<string | null> {
  const current = await tx.user.findFirst({
    where: {
      id: user.id,
      organizationId: user.organizationId,
    },
    select: { avatarImage: true },
  });
  if (!current) throw new Error('Compte avatar introuvable dans le tenant courant.');
  return current.avatarImage;
}

export async function setEmojiAvatarAction(
  emojiValue: string,
  color: string,
  framingInput?: Partial<AvatarFraming>,
): Promise<AvatarResult> {
  if (!emojiAvatarInput.safeParse({ emojiValue, color, framingInput }).success) return { ok: false, error: 'Avatar invalide.' };
  const user = await requireUser();
  let emoji: string;
  try {
    const candidate = emojiValue.trim();
    // Le catalogue embarqué peut connaître des séquences Unicode plus récentes
    // que la propriété RegExp fournie par la version de Node du serveur.
    emoji = ALL_AVATAR_EMOJIS.has(candidate)
      ? candidate
      : normalizeAvatarEmoji(candidate);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof AvatarFramingError
        ? error.message
        : 'Emoji invalide.',
    };
  }
  if (!/^#[0-9a-f]{6}$/i.test(color)) return { ok: false, error: 'Couleur invalide.' };
  const framing = framingResult(framingInput ?? {});
  if ('ok' in framing) return framing;
  const previousImage = await db.$transaction(async (tx) => {
    const oldImage = await currentAvatarImage(tx, user);
    await tx.user.update({
      where: { id: user.id },
      data: {
        avatarEmoji: emoji,
        avatarColor: color.toUpperCase(),
        avatarImage: null,
        avatarZoom: framing.zoom,
        avatarOffsetX: framing.offsetX,
        avatarOffsetY: framing.offsetY,
      },
    });
    await audit({
      organizationId: user.organizationId,
      actorId: user.id,
      action: 'user.avatar.update',
      subjectType: 'user',
      subjectId: user.id,
      data: {
        kind: 'emoji',
        framing: {
          zoom: framing.zoom,
          offsetX: framing.offsetX,
          offsetY: framing.offsetY,
        },
      },
    }, tx);
    return oldImage;
  });
  await removeStoredAvatarImage(previousImage);
  revalidatePath('/', 'layout');
  return { ok: true };
}

export async function uploadAvatarAction(formData: FormData): Promise<AvatarResult> {
  const user = await requireUser();
  const file = formData.get('avatar');
  if (!(file instanceof File)) return { ok: false, error: 'Aucun fichier reçu.' };
  if (file.size === 0) return { ok: false, error: 'Fichier vide.' };
  if (file.size > MAX_SIZE) return { ok: false, error: 'Image trop lourde (5 Mo maximum).' };
  const framing = framingResult({
    zoom: formData.get('zoom'),
    offsetX: formData.get('offsetX'),
    offsetY: formData.get('offsetY'),
  });
  if ('ok' in framing) return framing;

  const bytes = new Uint8Array(await file.arrayBuffer());
  const ext = sniffAvatarImage(bytes);
  if (!ext) {
    return {
      ok: false,
      error: 'Format non pris en charge — PNG, JPEG, WebP ou GIF uniquement.',
    };
  }
  let metadata;
  try {
    metadata = validateAvatarImageMetadata(bytes, ext);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof AvatarFramingError
        ? error.message
        : 'Image invalide.',
    };
  }

  const rel = path.posix.join('avatars', `${randomBytes(24).toString('hex')}${ext}`);
  const root = path.resolve(uploadsDir());
  const full = path.resolve(root, rel);
  if (!full.startsWith(`${root}${path.sep}`)) throw new Error('Chemin avatar interne invalide.');
  await mkdir(path.dirname(full), { recursive: true, mode: 0o700 });
  await writeFile(full, bytes, { mode: 0o600 });

  let previousImage: string | null = null;
  try {
    previousImage = await db.$transaction(async (tx) => {
      const oldImage = await currentAvatarImage(tx, user);
      await tx.user.update({
        where: { id: user.id },
        data: {
          avatarImage: rel,
          avatarEmoji: null,
          avatarZoom: framing.zoom,
          avatarOffsetX: framing.offsetX,
          avatarOffsetY: framing.offsetY,
        },
      });
      await audit({
        organizationId: user.organizationId,
        actorId: user.id,
        action: 'user.avatar.update',
        subjectType: 'user',
        subjectId: user.id,
        data: {
          kind: metadata.frames > 1 ? 'animated_image' : 'image',
          width: metadata.width,
          height: metadata.height,
          frames: metadata.frames,
          framing: {
            zoom: framing.zoom,
            offsetX: framing.offsetX,
            offsetY: framing.offsetY,
          },
        },
      }, tx);
      return oldImage;
    });
  } catch (error) {
    await removeStoredAvatarImage(rel);
    throw error;
  }
  await removeStoredAvatarImage(previousImage);
  revalidatePath('/', 'layout');
  return { ok: true };
}

export async function updateAvatarFramingAction(
  input: Partial<AvatarFraming> & { color: string },
): Promise<AvatarResult> {
  if (!framingUpdateInput.safeParse(input).success) return { ok: false, error: 'Cadrage invalide.' };
  const user = await requireUser();
  const color = typeof input?.color === 'string'
    ? input.color.trim().toUpperCase()
    : '';
  if (!/^#[0-9A-F]{6}$/.test(color)) {
    return { ok: false, error: 'Couleur invalide.' };
  }
  const framing = framingResult(input);
  if ('ok' in framing) return framing;
  await db.$transaction(async (tx) => {
    await currentAvatarImage(tx, user);
    await tx.user.update({
      where: { id: user.id },
      data: {
        avatarColor: color,
        avatarZoom: framing.zoom,
        avatarOffsetX: framing.offsetX,
        avatarOffsetY: framing.offsetY,
      },
    });
    await audit({
      organizationId: user.organizationId,
      actorId: user.id,
      action: 'user.avatar.frame',
      subjectType: 'user',
      subjectId: user.id,
      data: {
        zoom: framing.zoom,
        offsetX: framing.offsetX,
        offsetY: framing.offsetY,
        color,
      },
    }, tx);
  });
  revalidatePath('/', 'layout');
  return { ok: true };
}

export async function clearAvatarAction(): Promise<AvatarResult> {
  const user = await requireUser();
  const previousImage = await db.$transaction(async (tx) => {
    const oldImage = await currentAvatarImage(tx, user);
    await tx.user.update({
      where: { id: user.id },
      data: {
        avatarEmoji: null,
        avatarColor: null,
        avatarImage: null,
        avatarZoom: DEFAULT_AVATAR_FRAMING.zoom,
        avatarOffsetX: DEFAULT_AVATAR_FRAMING.offsetX,
        avatarOffsetY: DEFAULT_AVATAR_FRAMING.offsetY,
      },
    });
    await audit({
      organizationId: user.organizationId,
      actorId: user.id,
      action: 'user.avatar.clear',
      subjectType: 'user',
      subjectId: user.id,
    }, tx);
    return oldImage;
  });
  await removeStoredAvatarImage(previousImage);
  revalidatePath('/', 'layout');
  return { ok: true };
}
