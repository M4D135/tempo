'use server';

import { z } from 'zod';
import { revalidatePath } from 'next/cache';
import { requireUser } from '@/server/auth';
import { DomainError } from '@/server/services/errors';
import { TeamPlanningError } from '@/server/domain/team-planning';
import type { ShiftSwapAction } from '@/server/domain/shift-exchanges';
import { previewShiftReplacement, applyShiftReplacement, proposeShiftSwap, respondShiftSwap, suggestPublishedShiftReplacements } from '@/server/services/shift-exchanges';

const id = z.string().min(1).max(150);
const version = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
type Result<T> = { ok: true; data: T } | { ok: false; error: string };
async function run<T>(fn: () => Promise<T>, mutation: boolean): Promise<Result<T>> {
  try {
    const data = await fn();
    if (mutation) for (const path of ['/planning-equipe', '/planning-equipe/echanges', '/planning-equipe/equite', '/calendrier', '/pilotage', '/accueil', '/notifications']) revalidatePath(path);
    return { ok: true, data };
  } catch (error) {
    if (error instanceof DomainError || error instanceof TeamPlanningError) return { ok: false, error: error.message };
    throw error;
  }
}

export async function previewReplacementAction(input: { shiftId: string; candidateId: string }) {
  const actor = await requireUser();
  const parsed = z.object({ shiftId: id, candidateId: id }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: 'Choisissez un créneau et une personne.' };
  return run(() => previewShiftReplacement(actor, parsed.data.shiftId, parsed.data.candidateId), false);
}
export async function applyReplacementAction(input: { shiftId: string; candidateId: string; version: number; exceptionReason?: string }) {
  const actor = await requireUser();
  const parsed = z.object({ shiftId: id, candidateId: id, version, exceptionReason: z.string().trim().max(1000).optional() }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: 'Recommencez la prévisualisation du remplacement.' };
  return run(() => applyShiftReplacement(actor, parsed.data), true);
}
export async function proposeSwapAction(input: { offeredShiftId: string; requestedShiftId: string; offeredVersion: number; requestedVersion: number; message?: string }) {
  const actor = await requireUser();
  const parsed = z.object({ offeredShiftId: id, requestedShiftId: id, offeredVersion: version, requestedVersion: version, message: z.string().trim().max(500).optional() }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: 'Choisissez deux créneaux ; le message est limité à 500 caractères.' };
  return run(() => proposeShiftSwap(actor, parsed.data), true);
}
export async function respondSwapAction(input: { id: string; version: number; action: ShiftSwapAction; exceptionReason?: string }) {
  const actor = await requireUser();
  const parsed = z.object({ id, version, action: z.enum(['peer_accept', 'peer_decline', 'peer_retract', 'manager_approve', 'manager_decline', 'cancel']), exceptionReason: z.string().trim().max(1000).optional() }).safeParse(input);
  if (!parsed.success) return { ok: false as const, error: 'Actualisez l’échange avant de répondre.' };
  return run(() => respondShiftSwap(actor, parsed.data), true);
}

export async function suggestPublishedReplacementsAction(shiftId: string) {
  const actor = await requireUser();
  if (!id.safeParse(shiftId).success) return { ok: false as const, error: 'Choisissez un créneau publié.' };
  return run(() => suggestPublishedShiftReplacements(actor, shiftId), false);
}
