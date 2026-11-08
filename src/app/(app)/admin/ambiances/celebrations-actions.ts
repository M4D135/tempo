'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionInput } from '@/server/action-input';
import { DomainError } from '@/server/services/errors';
import {
  getCelebrationSettings,
  setCelebrationSettings,
  type CelebrationSettings,
} from '@/server/services/celebrations';
import type { AmbienceOverride } from '@/lib/ambience';

// Constat S6 : formes validées en tête ; les valeurs sont normalisées par le service.
const celebrationInput = z.record(z.string().max(60), z.unknown());
const ambienceOverridesInput = z.record(z.string().max(60), z.object({ enabled: z.boolean() }).loose());

export interface CelebrationResult {
  ok: boolean;
  error?: string;
}

export async function setCelebrationSettingsAction(
  input: Partial<CelebrationSettings>,
): Promise<CelebrationResult> {
  try {
    const admin = await requireUser();
    actionInput(celebrationInput, input);
    await setCelebrationSettings(admin, input);
    revalidatePath('/admin/modules');
    revalidatePath('/accueil');
    return { ok: true };
  } catch (error) {
    if (error instanceof DomainError) return { ok: false, error: error.message };
    console.error(error);
    return { ok: false, error: 'Modification impossible. Réessayez.' };
  }
}

export interface AmbianceSaveResult {
  ok: boolean;
  message?: string;
  error?: string;
}

export async function saveAmbianceOverridesAction(
  input: Record<string, AmbienceOverride>,
): Promise<AmbianceSaveResult> {
  try {
    const admin = await requireUser();
    actionInput(ambienceOverridesInput, input);
    const current = await getCelebrationSettings(admin.organizationId);
    await setCelebrationSettings(admin, { ...current, ambience: input });
    revalidatePath('/admin/ambiances');
    revalidatePath('/accueil');
    const disabled = Object.values(input).filter((entry) => entry.enabled === false).length;
    const customized = Object.values(input).filter(
      (entry) => entry.enabled && ((entry.glyphs?.length ?? 0) > 0 || entry.accent),
    ).length;
    return {
      ok: true,
      message: `Ambiances enregistrées — ${disabled} moment(s) coupé(s), ${customized} personnalisé(s).`,
    };
  } catch (error) {
    if (error instanceof DomainError) return { ok: false, error: error.message };
    console.error(error);
    return { ok: false, error: 'Enregistrement impossible. Réessayez.' };
  }
}
