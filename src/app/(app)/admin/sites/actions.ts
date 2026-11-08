'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionId, actionInput } from '@/server/action-input';
import { DomainError } from '@/server/services/errors';
import {
  deleteSite,
  upsertSite,
  type SiteInput,
} from '@/server/services/sites';

export interface SiteActionResult {
  ok: boolean;
  error?: string;
}

function toMessage(error: unknown): string {
  if (error instanceof DomainError) return error.message;
  if (error && typeof error === 'object' && 'code' in error
    && (error as { code: string }).code === 'P2002') {
    return 'Un site porte déjà ce nom dans votre organisation.';
  }
  console.error(error);
  return 'Enregistrement impossible. Réessayez.';
}

export async function upsertSiteAction(
  siteId: string | null,
  input: SiteInput,
): Promise<SiteActionResult> {
  try {
    const admin = await requireUser();
    const validated = actionInput(
      z.object({
        siteId: actionId.nullable(),
        input: z.object({ name: z.string().max(200), address: z.string().max(300).nullable().optional(), postalCode: z.string().max(20).nullable().optional(),
          city: z.string().max(120).nullable().optional(), latitude: z.number().nullable().optional(), longitude: z.number().nullable().optional(),
          holidayCalendarId: actionId.nullable().optional(), active: z.boolean() }).loose(),
      }),
      { siteId, input },
    );
    await upsertSite(admin, validated.siteId, input);
    revalidatePath('/admin/sites');
    revalidatePath('/agences');
    revalidatePath('/admin/utilisateurs');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: toMessage(error) };
  }
}

export async function deleteSiteAction(siteId: string): Promise<SiteActionResult> {
  try {
    const admin = await requireUser();
    const validated = actionInput(
      z.object({ siteId: actionId }),
      { siteId },
    );
    await deleteSite(admin, validated.siteId);
    revalidatePath('/admin/sites');
    revalidatePath('/agences');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: toMessage(error) };
  }
}
