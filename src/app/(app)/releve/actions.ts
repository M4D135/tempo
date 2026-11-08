'use server';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionId, actionInput, actionVersion } from '@/server/action-input';
import { DomainError } from '@/server/services/errors';
import { acknowledgeShiftHandover, publishShiftHandover, saveShiftHandover, withdrawShiftHandoverRevision } from '@/server/services/shift-handovers';
import { takeRateLimit } from '@/lib/rate-limit';

async function action(run: (actor: Awaited<ReturnType<typeof requireUser>>) => Promise<unknown>) {
  try {
    const actor = await requireUser();
    if (!takeRateLimit(`shift-handover:${actor.id}`, 30, 60_000).allowed) return { ok: false as const, error: 'Trop de modifications rapprochées. Réessayez dans une minute.' };
    await run(actor);
    revalidatePath('/releve');
    revalidatePath('/notifications');
    return { ok: true as const };
  } catch (error) {
    if (error instanceof DomainError) return { ok: false as const, error: error.message };
    throw error;
  }
}

export async function saveHandoverAction(teamId: string, input: Parameters<typeof saveShiftHandover>[2]) {
  return action(async (actor) => {
    const validated = actionInput(z.object({ teamId: actionId, input: z.object({ id: actionId.optional(), expectedVersion: actionVersion.optional(), workDate: z.string().max(10),
      slotCode: z.string().max(40).nullable().optional(), content: z.unknown() }) }), { teamId, input });
    await saveShiftHandover(actor, validated.teamId, validated.input);
  });
}

export async function publishHandoverAction(id: string, version: number) {
  return action(async (actor) => {
    const validated = actionInput(z.object({ id: actionId, version: actionVersion }), { id, version });
    await publishShiftHandover(actor, validated.id, validated.version);
  });
}

export async function readHandoverAction(revisionId: string, digest: string) {
  return action(async (actor) => {
    const validated = actionInput(z.object({ revisionId: actionId, digest: z.string().min(1).max(200) }), { revisionId, digest });
    await acknowledgeShiftHandover(actor, validated.revisionId, validated.digest);
  });
}

export async function withdrawHandoverAction(revisionId: string) {
  return action(async (actor) => {
    const validated = actionInput(z.object({ revisionId: actionId }), { revisionId });
    await withdrawShiftHandoverRevision(actor, validated.revisionId);
  });
}
