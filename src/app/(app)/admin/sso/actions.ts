'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionInput } from '@/server/action-input';
import { DomainError } from '@/server/services/errors';
import {
  setSsoSettings,
  type SsoSettingsInput,
} from '@/server/services/sso-settings';

export interface SsoActionResult {
  ok: boolean;
  error?: string;
}

export async function setSsoSettingsAction(
  input: SsoSettingsInput,
): Promise<SsoActionResult> {
  try {
    const admin = await requireUser();
    const validated = actionInput(z.object({ enabled: z.boolean(), issuer: z.string().max(500), clientId: z.string().max(300),
      clientSecret: z.string().max(1000).optional(), scopes: z.string().max(500) }), input);
    await setSsoSettings(admin, validated);
    revalidatePath('/admin/sso');
    revalidatePath('/login');
    return { ok: true };
  } catch (error) {
    if (error instanceof DomainError) return { ok: false, error: error.message };
    console.error(error);
    return { ok: false, error: 'Enregistrement impossible. Réessayez.' };
  }
}
