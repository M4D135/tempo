'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionId, actionInput } from '@/server/action-input';
import {
  deleteMessage,
  markAllRead,
  markConversationRead,
  markRead,
  sendMessage,
} from '@/server/services/messages';

export type MsgResult =
  | { ok: true; message?: string }
  | { ok: false; error: string };

const sendSchema = z.object({
  recipientId: actionId.optional(),
  subject: z.string().max(200).default(''),
  body: z.string().min(1, 'Le message ne peut pas être vide.').max(5000),
});

export async function sendMessageAction(input: z.input<typeof sendSchema>): Promise<MsgResult> {
  const user = await requireUser();
  const parsed = sendSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  try {
    await sendMessage(user, parsed.data);
    revalidatePath('/messagerie');
    return { ok: true, message: 'Message envoyé.' };
  } catch (e) {
    if (e && typeof e === 'object' && 'message' in e) {
      return { ok: false, error: (e as { message: string }).message };
    }
    throw e;
  }
}

export async function markReadAction(messageId: string): Promise<void> {
  // Constat S6 : identifiant validé en tête.
  if (!actionId.safeParse(messageId).success) return;
  const user = await requireUser();
  await markRead(messageId, user);
  revalidatePath('/messagerie');
}

export async function markAllReadAction(): Promise<void> {
  const user = await requireUser();
  await markAllRead(user);
  revalidatePath('/messagerie');
}

export async function markConversationReadAction(otherUserId: string): Promise<MsgResult> {
  const user = await requireUser();
  try {
    await markConversationRead(user, actionInput(actionId, otherUserId));
    revalidatePath('/messagerie');
    return { ok: true };
  } catch (e) {
    if (e && typeof e === 'object' && 'message' in e) {
      return { ok: false, error: (e as { message: string }).message };
    }
    throw e;
  }
}

export async function deleteMessageAction(messageId: string): Promise<MsgResult> {
  const user = await requireUser();
  try {
    await deleteMessage(actionInput(actionId, messageId), user);
    revalidatePath('/messagerie');
    return { ok: true };
  } catch (e) {
    if (e && typeof e === 'object' && 'message' in e) {
      return { ok: false, error: (e as { message: string }).message };
    }
    throw e;
  }
}
