'use server';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionId, actionInput, actionVersion } from '@/server/action-input';
import { takeRateLimit } from '@/lib/rate-limit';
import { updateFeatureConfiguration } from '@/server/services/feature-configuration';
import { FeatureConfigurationError, type FeatureChanges } from '@/server/domain/feature-configuration';
import { DomainError } from '@/server/services/errors';

export async function saveFeatureConfigurationAction(input: { teamId?: string; expectedVersion: number; expectedOrganizationVersion?: number; changes: FeatureChanges }) {
  const actor = await requireUser();
  if (!takeRateLimit(`feature-settings:${actor.id}`, 30, 60_000).allowed) return { ok: false as const, error: 'Patientez une minute avant de réessayer.' };
  try {
    // Constat S6 : forme validée en tête ; les changements sont normalisés par le service.
    actionInput(z.object({ teamId: actionId.optional(), expectedVersion: actionVersion, expectedOrganizationVersion: actionVersion.optional(),
      changes: z.record(z.string().max(60), z.unknown()) }), input);
    const data = await updateFeatureConfiguration(actor, input);
    revalidatePath('/', 'layout');
    return { ok: true as const, data };
  } catch (error) {
    if (error instanceof FeatureConfigurationError || error instanceof DomainError) return { ok: false as const, error: error.message };
    throw error;
  }
}
