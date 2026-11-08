'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionId, actionInput } from '@/server/action-input';
import { DomainError } from '@/server/services/errors';
import { setUserPermissionOverride } from '@/server/services/user-permissions';

export interface OverrideResult {
  ok: boolean;
  error?: string;
}

export async function setUserPermissionOverrideAction(
  userId: string,
  permission: string,
  effect: 'ALLOW' | 'DENY' | null,
): Promise<OverrideResult> {
  try {
    const admin = await requireUser();
    const input = actionInput(z.object({ userId: actionId, permission: z.string().min(1).max(200), effect: z.enum(['ALLOW', 'DENY']).nullable() }), { userId, permission, effect });
    await setUserPermissionOverride(admin, input.userId, input.permission, input.effect);
    revalidatePath(`/admin/utilisateurs/${input.userId}/permissions`);
    return { ok: true };
  } catch (error) {
    if (error instanceof DomainError) return { ok: false, error: error.message };
    console.error(error);
    return { ok: false, error: 'Modification impossible. Réessayez.' };
  }
}
