'use server';

import { z } from 'zod';
import { revalidatePath } from 'next/cache';
import { requireUser } from '@/server/auth';
import { DomainError } from '@/server/services/errors';
import { requestHandover, respondHandover, updateRequestHandover } from '@/server/services/handover';

type Result = { ok: true } | { ok: false; error: string };
const reference = z.object({ id: z.string().min(1).max(200), version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });

async function run(fn: () => Promise<{ requestId: string }>): Promise<Result> {
  try {
    const result = await fn();
    revalidatePath('/relais');
    revalidatePath('/accueil');
    revalidatePath('/pilotage');
    revalidatePath('/validations');
    revalidatePath(`/validations/${result.requestId}`);
    revalidatePath('/notifications');
    revalidatePath(`/demandes/${result.requestId}`);
    return { ok: true };
  } catch (error) {
    if (error instanceof DomainError) return { ok: false, error: error.message };
    throw error;
  }
}

export async function requestHandoverAction(input: { id: string; version: number }): Promise<Result> {
  const actor = await requireUser();
  const parsed = reference.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'Actualisez la demande avant de solliciter votre relais.' };
  return run(() => requestHandover(actor, parsed.data.id, parsed.data.version));
}

export async function respondHandoverAction(input: { id: string; version: number; response: 'ACCEPTED' | 'DECLINED' }): Promise<Result> {
  const actor = await requireUser();
  const parsed = reference.extend({ response: z.enum(['ACCEPTED', 'DECLINED']) }).safeParse(input);
  if (!parsed.success) return { ok: false, error: 'Actualisez la sollicitation avant de répondre.' };
  return run(() => respondHandover(actor, parsed.data.id, parsed.data.version, parsed.data.response));
}

export async function updateRequestHandoverAction(input: { id: string; version: number; backupUserId: string | null; handoverNote: string | null }): Promise<Result> {
  const actor = await requireUser();
  const parsed = reference.extend({
    backupUserId: z.string().min(1).max(200).nullable(),
    handoverNote: z.string().trim().max(2000, 'La note de passation est limitée à 2 000 caractères.').nullable(),
  }).safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Vérifiez les informations de passation.' };
  return run(() => updateRequestHandover(actor, parsed.data.id, parsed.data.version, parsed.data));
}
