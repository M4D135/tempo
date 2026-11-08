'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionDate, actionId, actionInput } from '@/server/action-input';
import { DomainError } from '@/server/services/errors';
import {
  cancelOwnRequest, reopenRequest, requestCancellation, submitRequest,
} from '@/server/services/leave-requests';
import { requestShortening, type ShortenInput } from '@/server/services/shortening';

type ActionResult = { ok: true } | { ok: false; error: string };

async function run(fn: () => Promise<unknown>, path?: string): Promise<ActionResult> {
  try {
    await fn();
    revalidatePath('/demandes');
    revalidatePath('/mes-conges');
    revalidatePath('/accueil');
    revalidatePath('/pilotage');
    revalidatePath('/validations');
    revalidatePath('/relais');
    if (path) revalidatePath(path);
    return { ok: true };
  } catch (e) {
    if (e instanceof DomainError) return { ok: false, error: e.message };
    throw e;
  }
}

export async function cancelRequestAction(id: string): Promise<ActionResult> {
  const user = await requireUser();
  return run(() => {
    const input = actionInput(z.object({ id: actionId }), { id });
    return cancelOwnRequest(user, input.id);
  }, `/demandes/${id}`);
}

export async function requestCancellationAction(id: string): Promise<ActionResult> {
  const user = await requireUser();
  return run(() => {
    const input = actionInput(z.object({ id: actionId }), { id });
    return requestCancellation(user, input.id);
  }, `/demandes/${id}`);
}

export async function reopenRequestAction(id: string): Promise<ActionResult> {
  const user = await requireUser();
  return run(() => {
    const input = actionInput(z.object({ id: actionId }), { id });
    return reopenRequest(user, input.id);
  }, `/demandes/${id}`);
}

export async function resubmitRequestAction(id: string): Promise<ActionResult> {
  const user = await requireUser();
  return run(() => {
    const input = actionInput(z.object({ id: actionId }), { id });
    return submitRequest(user, input.id);
  }, `/demandes/${id}`);
}

export async function requestShorteningAction(id: string, input: ShortenInput): Promise<ActionResult> {
  const user = await requireUser();
  return run(() => {
    const validated = actionInput(z.object({ id: actionId, input: z.object({ newEndDate: actionDate, newEndPart: z.enum(['FULL', 'MORNING', 'AFTERNOON']) }) }), { id, input });
    return requestShortening(user, validated.id, validated.input);
  }, `/demandes/${id}`);
}
