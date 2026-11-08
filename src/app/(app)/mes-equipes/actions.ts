'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionId, actionInput } from '@/server/action-input';
import { DomainError } from '@/server/services/errors';
import {
  cancelTeamTransfer,
  claimTeam,
  decideTeamTransfer,
  proposeTeamTransfer,
  releaseTeam,
} from '@/server/services/team-assignment';

export interface AssignmentResult {
  ok: boolean;
  error?: string;
}

function messageOf(error: unknown): string {
  if (error instanceof DomainError) return error.message;
  console.error(error);
  return 'Une erreur inattendue est survenue. Réessayez.';
}

const transferMessage = z.string().max(2000).nullable().optional();

export async function claimTeamAction(teamId: string): Promise<AssignmentResult> {
  try {
    const user = await requireUser();
    const input = actionInput(z.object({ teamId: actionId }), { teamId });
    await claimTeam(user, input.teamId);
    revalidatePath('/mes-equipes');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}

export async function releaseTeamAction(teamId: string): Promise<AssignmentResult> {
  try {
    const user = await requireUser();
    const input = actionInput(z.object({ teamId: actionId }), { teamId });
    await releaseTeam(user, input.teamId);
    revalidatePath('/mes-equipes');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}

export async function proposeTeamTransferAction(input: {
  teamId: string;
  toManagerId: string;
  message?: string;
}): Promise<AssignmentResult> {
  try {
    const user = await requireUser();
    const validated = actionInput(z.object({ teamId: actionId, toManagerId: actionId, message: transferMessage }), input);
    await proposeTeamTransfer(user, validated);
    revalidatePath('/mes-equipes');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}

export async function decideTeamTransferAction(
  requestId: string,
  accept: boolean,
): Promise<AssignmentResult> {
  try {
    const user = await requireUser();
    const input = actionInput(z.object({ requestId: actionId, accept: z.boolean() }), { requestId, accept });
    await decideTeamTransfer(user, input.requestId, input.accept);
    revalidatePath('/mes-equipes');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}

export async function cancelTeamTransferAction(requestId: string): Promise<AssignmentResult> {
  try {
    const user = await requireUser();
    const input = actionInput(z.object({ requestId: actionId }), { requestId });
    await cancelTeamTransfer(user, input.requestId);
    revalidatePath('/mes-equipes');
    return { ok: true };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}
