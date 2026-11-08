'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionId, actionInput } from '@/server/action-input';
import type { AvatarFraming } from '@/server/domain/avatar-framing';
import { DomainError } from '@/server/services/errors';
import {
  resetTeamAvatar,
  setTeamEmojiAvatar,
  updateTeamAvatarFraming,
  uploadTeamAvatar,
} from '@/server/services/team-avatars';

export type TeamAvatarActionResult =
  | { ok: true; emoji?: string }
  | { ok: false; error: string };

// Constat S6 : arguments nus validés en tête ; le service normalise ensuite.
const framingInput = z.object({ zoom: z.number(), offsetX: z.number(), offsetY: z.number() });
const avatarColor = z.string().max(7);

function failure(error: unknown): TeamAvatarActionResult {
  if (error instanceof DomainError) return { ok: false, error: error.message };
  throw error;
}

function refreshTeamAvatar(teamId: string) {
  revalidatePath('/', 'layout');
  revalidatePath('/admin/equipes');
  revalidatePath(`/admin/equipes/${teamId}`);
  revalidatePath(`/admin/equipes/${teamId}/avatar`);
  revalidatePath('/admin/continuite');
  revalidatePath('/accueil');
  revalidatePath('/calendrier');
}

export async function setTeamEmojiAvatarAction(
  teamId: string,
  emoji: string,
  color: string,
  framing: AvatarFraming,
): Promise<TeamAvatarActionResult> {
  const actor = await requireUser();
  try {
    const input = actionInput(z.object({ teamId: actionId, emoji: z.string().max(64), color: avatarColor, framing: framingInput }), { teamId, emoji, color, framing });
    await setTeamEmojiAvatar(actor, input.teamId, input.emoji, { ...input.framing, color: input.color });
    refreshTeamAvatar(input.teamId);
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

export async function uploadTeamAvatarAction(
  teamId: string,
  formData: FormData,
): Promise<TeamAvatarActionResult> {
  const actor = await requireUser();
  try {
    const input = actionInput(z.object({ teamId: actionId, formData: z.instanceof(FormData) }), { teamId, formData });
    await uploadTeamAvatar(actor, input.teamId, input.formData);
    refreshTeamAvatar(input.teamId);
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

export async function updateTeamAvatarFramingAction(
  teamId: string,
  input: AvatarFraming & { color?: string },
): Promise<TeamAvatarActionResult> {
  const actor = await requireUser();
  try {
    const valid = actionInput(z.object({ teamId: actionId, input: framingInput.extend({ color: avatarColor.optional() }) }), { teamId, input });
    await updateTeamAvatarFraming(actor, valid.teamId, {
      ...valid.input,
      color: valid.input.color ?? '',
    });
    refreshTeamAvatar(valid.teamId);
    return { ok: true };
  } catch (error) {
    return failure(error);
  }
}

export async function resetTeamAvatarAction(
  teamId: string,
): Promise<TeamAvatarActionResult> {
  const actor = await requireUser();
  try {
    const input = actionInput(z.object({ teamId: actionId }), { teamId });
    const emoji = await resetTeamAvatar(actor, input.teamId);
    refreshTeamAvatar(input.teamId);
    return { ok: true, emoji };
  } catch (error) {
    return failure(error);
  }
}
