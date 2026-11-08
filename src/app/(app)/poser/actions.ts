'use server';

import { z } from 'zod';
import { revalidatePath } from 'next/cache';
import { requireUser } from '@/server/auth';
import { DomainError } from '@/server/services/errors';
import {
  createRequest, simulateRequest, submitRequest, updateRequest,
} from '@/server/services/leave-requests';
import { isValidISODate } from '@/lib/dates';
import { getBackupSuggestions, suggestLeaveAlternatives } from '@/server/services/leave-assistance';

const isoDate = z.string().refine(isValidISODate, 'Date invalide.');

const simulateSchema = z.object({
  leaveTypeId: z.string().min(1),
  startDate: isoDate,
  endDate: isoDate,
  startPart: z.enum(['FULL', 'MORNING', 'AFTERNOON']),
  endPart: z.enum(['FULL', 'MORNING', 'AFTERNOON']),
  excludeRequestId: z.string().optional(),
});

export type SimulatePayload = z.infer<typeof simulateSchema>;

export async function backupSuggestionsAction(payload: SimulatePayload) {
  const user = await requireUser();
  const parsed = simulateSchema.safeParse(payload);
  if (!parsed.success) return { ok: false as const, error: 'Vérifiez le type et les dates.' };
  try {
    return { ok: true as const, result: await getBackupSuggestions(user, parsed.data) };
  } catch (error) {
    if (error instanceof DomainError) return { ok: false as const, error: error.message };
    throw error;
  }
}

export async function leaveAlternativesAction(payload: SimulatePayload) {
  const user = await requireUser();
  const parsed = simulateSchema.safeParse(payload);
  if (!parsed.success) return { ok: false as const, error: 'Vérifiez le type et les dates.' };
  try {
    return { ok: true as const, result: await suggestLeaveAlternatives(user, parsed.data) };
  } catch (error) {
    if (error instanceof DomainError) return { ok: false as const, error: error.message };
    throw error;
  }
}

export async function simulateAction(payload: SimulatePayload) {
  const user = await requireUser();
  const parsed = simulateSchema.safeParse(payload);
  if (!parsed.success) {
    return { ok: false as const, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  }
  try {
    const result = await simulateRequest(user, parsed.data, parsed.data.excludeRequestId);
    return { ok: true as const, result };
  } catch (e) {
    if (e instanceof DomainError) return { ok: false as const, error: e.message };
    throw e;
  }
}

const submitSchema = simulateSchema.omit({ excludeRequestId: true }).extend({
  publicComment: z.string().trim().max(2000).optional(),
  privateReason: z.string().trim().max(2000).optional(),
  backupUserId: z.string().optional(),
  handoverNote: z.string().trim().max(2000, 'La note de passation est limitée à 2 000 caractères.').optional(),
  asDraft: z.boolean(),
  /** Demande existante reprise (brouillon ou modifications demandées). */
  requestId: z.string().optional(),
});

export type SubmitPayload = z.infer<typeof submitSchema>;

export async function submitLeaveAction(payload: SubmitPayload) {
  const user = await requireUser();
  const parsed = submitSchema.safeParse(payload);
  if (!parsed.success) {
    return { ok: false as const, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  }
  const data = parsed.data;
  let savedRequestId = data.requestId;
  try {
    const input = {
      leaveTypeId: data.leaveTypeId,
      startDate: data.startDate,
      endDate: data.endDate,
      startPart: data.startPart,
      endPart: data.endPart,
      publicComment: data.publicComment || null,
      privateReason: data.privateReason || null,
      backupUserId: data.backupUserId || null,
      handoverNote: data.handoverNote || null,
    };
    const request = data.requestId
      ? await updateRequest(user, data.requestId, input)
      : await createRequest(user, input);
    savedRequestId = request.id;
    for (const path of ['/accueil', '/mes-conges', '/pilotage', '/validations', '/relais', `/demandes/${request.id}`]) {
      revalidatePath(path);
    }
    if (!data.asDraft) {
      const submitted = await submitRequest(user, request.id);
      return {
        ok: true as const,
        requestId: submitted.id,
        submitted: true,
        approved: submitted.status === 'APPROVED',
        approverNames: await approverNamesFor(submitted.id),
      };
    }
    return { ok: true as const, requestId: request.id, submitted: false, approved: false, approverNames: [] };
  } catch (e) {
    if (e instanceof DomainError) {
      return { ok: false as const, error: e.message, requestId: savedRequestId };
    }
    throw e;
  }
}

async function approverNamesFor(requestId: string): Promise<string[]> {
  const { db } = await import('@/server/db');
  const steps = await db.approvalStep.findMany({
    where: { leaveRequestId: requestId, status: 'PENDING' },
    orderBy: { sequence: 'asc' },
    include: { approver: true },
  });
  return steps.map((s) => s.approver.displayName ?? `${s.approver.firstName} ${s.approver.lastName}`);
}
