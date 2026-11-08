'use server';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionId, actionInput, actionVersion } from '@/server/action-input';
import { updateSkillValidity } from '@/server/services/skills-validity';
import { DomainError } from '@/server/services/errors';
import { takeRateLimit } from '@/lib/rate-limit';

export async function saveSkillValidityAction(input: Parameters<typeof updateSkillValidity>[1]) {
  try {
    const actor = await requireUser();
    if (!takeRateLimit(`skill-validity:${actor.id}`, 30, 60_000).allowed) return { ok: false as const, error: 'Trop de modifications rapprochées. Réessayez dans une minute.' };
    // Constat S6 : forme validée en tête ; la validité est analysée par le service.
    const valid = actionInput(z.object({ userId: actionId, skillId: actionId, expectedVersion: actionVersion, validity: z.unknown() }), input);
    const result = await updateSkillValidity(actor, valid);
    for (const path of ['/admin/competences', '/pilotage', '/planning-equipe', '/planning-equipe/echanges']) revalidatePath(path);
    return { ok: true as const, ...result };
  } catch (error) {
    if (error instanceof DomainError) return { ok: false as const, error: error.message };
    throw error;
  }
}
