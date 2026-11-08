'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionInput } from '@/server/action-input';
import { DomainError } from '@/server/services/errors';
import { setMessagingEnabled } from '@/server/services/messages';

export interface MessagingModuleResult {
  ok: boolean;
  error?: string;
}

export async function setMessagingEnabledAction(
  enabled: boolean,
): Promise<MessagingModuleResult> {
  try {
    const admin = await requireUser();
    const input = actionInput(z.object({ enabled: z.boolean() }), { enabled });
    await setMessagingEnabled(admin, input.enabled);
    revalidatePath('/messagerie');
    return { ok: true };
  } catch (error) {
    if (error instanceof DomainError) return { ok: false, error: error.message };
    console.error(error);
    return { ok: false, error: 'Modification impossible. Réessayez.' };
  }
}
