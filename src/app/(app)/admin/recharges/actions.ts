'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireAllPermissions } from '@/server/acl/engine';
import type { SessionUser } from '@/server/auth';
import { DomainError } from '@/server/services/errors';
import {
  catchUpRechargeOccurrence,
  createRechargeProgram,
  previewRechargeActivation,
  previewRechargeCatchUp,
  previewRechargeProgram,
  previewRechargeProgramEdit,
  setRechargeProgramStatus,
  updateRechargeProgram,
  type RechargeActivationPreview,
  type RechargeCatchUpPreview,
  type RechargeDraft,
  type RechargeEditPreview,
  type RechargePreview,
} from '@/server/services/recharge-programs';

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date invalide (AAAA-MM-JJ).');
const previewHashSchema = z.string().regex(/^[a-f0-9]{64}$/i, 'Aperçu manquant ou invalide.');
const reasonSchema = z.string().trim().max(500, 'Le motif doit rester concis (500 caractères maximum).').nullable().optional();

const draftSchema = z.object({
  name: z.string().trim().min(1, 'Nom requis.').max(120),
  reason: reasonSchema,
  leaveTypeId: z.string().min(1),
  cadence: z.enum(['ONCE', 'MONTHLY', 'YEARLY']),
  firstDate: dateSchema,
  endDate: dateSchema.nullable().optional(),
  dayOfMonth: z.number().int().min(1).max(31).nullable().optional(),
  monthOfYear: z.number().int().min(1).max(12).nullable().optional(),
  quantity: z.number().positive().max(365),
  scope: z.enum(['ALL_ACTIVE', 'TEAM', 'USERS']),
  teamId: z.string().nullable().optional(),
  userIds: z.array(z.string()).nullable().optional(),
});

export interface RechargeResult {
  ok: boolean;
  error?: string;
  code?: string;
  message?: string;
}

type PreviewResult<T> = { ok: true; preview: T } | { ok: false; error: string; code?: string };

function toDraft(d: z.infer<typeof draftSchema>): RechargeDraft {
  return {
    name: d.name,
    reason: d.reason ?? null,
    leaveTypeId: d.leaveTypeId,
    cadence: d.cadence,
    firstDate: d.firstDate,
    endDate: d.endDate ?? null,
    dayOfMonth: d.dayOfMonth ?? null,
    monthOfYear: d.monthOfYear ?? null,
    quantity: d.quantity,
    scope: d.scope,
    teamId: d.teamId ?? null,
    userIds: d.userIds ?? null,
  };
}

function actorOf(user: SessionUser) {
  return { id: user.id, organizationId: user.organizationId };
}

function failure(error: unknown, fallback: string): RechargeResult {
  return {
    ok: false,
    error: error instanceof Error ? error.message : fallback,
    code: error instanceof DomainError ? error.code : undefined,
  };
}

/** Les deux droits sont requis : l'un crée le programme, l'autre écrit le solde. */
async function requireRechargeAdmin(): Promise<SessionUser> {
  return requireAllPermissions(['accrual.manage', 'balance.allocate']);
}

export async function previewRechargeAction(
  input: z.input<typeof draftSchema>,
): Promise<PreviewResult<RechargePreview>> {
  const admin = await requireRechargeAdmin();
  const parsed = draftSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  try {
    return { ok: true, preview: await previewRechargeProgram(actorOf(admin), toDraft(parsed.data)) };
  } catch (error) {
    const result = failure(error, 'Aperçu impossible.');
    return { ok: false, error: result.error!, code: result.code };
  }
}

export async function previewRechargeEditAction(
  id: string,
  input: z.input<typeof draftSchema>,
): Promise<PreviewResult<RechargeEditPreview>> {
  const admin = await requireRechargeAdmin();
  if (!z.string().min(1).safeParse(id).success) return { ok: false, error: 'Identifiant invalide.' };
  const parsed = draftSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  try {
    return { ok: true, preview: await previewRechargeProgramEdit(actorOf(admin), id, toDraft(parsed.data)) };
  } catch (error) {
    const result = failure(error, 'Aperçu impossible.');
    return { ok: false, error: result.error!, code: result.code };
  }
}

export async function createRechargeAction(
  input: z.input<typeof draftSchema>,
  previewHash: string,
): Promise<RechargeResult> {
  const admin = await requireRechargeAdmin();
  const parsed = draftSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  if (!previewHashSchema.safeParse(previewHash).success) {
    return { ok: false, error: 'Relancez l’aperçu avant de créer le programme.', code: 'preview_stale' };
  }
  try {
    await createRechargeProgram(actorOf(admin), toDraft(parsed.data), previewHash);
    revalidatePath('/admin/recharges');
    return { ok: true, message: 'Programme créé (en pause). Vérifiez son aperçu puis activez-le pour qu’il crédite.' };
  } catch (error) {
    return failure(error, 'Création impossible.');
  }
}

export async function updateRechargeAction(
  id: string,
  input: z.input<typeof draftSchema>,
  previewHash: string,
): Promise<RechargeResult> {
  const admin = await requireRechargeAdmin();
  if (!z.string().min(1).safeParse(id).success) return { ok: false, error: 'Identifiant invalide.' };
  const parsed = draftSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  if (!previewHashSchema.safeParse(previewHash).success) {
    return { ok: false, error: 'Relancez l’aperçu avant d’enregistrer.', code: 'preview_stale' };
  }
  try {
    await updateRechargeProgram(actorOf(admin), id, toDraft(parsed.data), previewHash);
    revalidatePath('/admin/recharges');
    return { ok: true, message: 'Programme mis à jour (nouvelle version). Les occurrences déjà exécutées restent inchangées.' };
  } catch (error) {
    return failure(error, 'Mise à jour impossible.');
  }
}

export async function previewRechargeActivationAction(id: string): Promise<PreviewResult<RechargeActivationPreview>> {
  const admin = await requireRechargeAdmin();
  if (!z.string().min(1).safeParse(id).success) return { ok: false, error: 'Identifiant invalide.' };
  try {
    return { ok: true, preview: await previewRechargeActivation(actorOf(admin), id) };
  } catch (error) {
    const result = failure(error, 'Aperçu d’activation impossible.');
    return { ok: false, error: result.error!, code: result.code };
  }
}

/**
 * Activation : l'aperçu hashé fixe la date d'effet et la liste vérifiée. Une
 * pause n'écrit aucun crédit et ne demande pas d'aperçu.
 */
export async function setRechargeStatusAction(
  id: string,
  active: boolean,
  previewHash?: string,
  reason?: string,
): Promise<RechargeResult> {
  const admin = await requireRechargeAdmin();
  if (!z.string().min(1).safeParse(id).success) return { ok: false, error: 'Identifiant invalide.' };
  if (typeof active !== 'boolean') return { ok: false, error: 'État invalide.' };
  if (active && !previewHashSchema.safeParse(previewHash).success) {
    return { ok: false, error: 'Relancez l’aperçu d’activation avant de confirmer.', code: 'preview_stale' };
  }
  const parsedReason = reasonSchema.safeParse(reason);
  if (!parsedReason.success) return { ok: false, error: parsedReason.error.issues[0]?.message ?? 'Motif invalide.' };
  try {
    await setRechargeProgramStatus(actorOf(admin), id, active, {
      previewHash: active ? previewHash : null,
      reason: parsedReason.data ?? null,
    });
    revalidatePath('/admin/recharges');
    return {
      ok: true,
      message: active
        ? 'Programme activé. Seules les occurrences à partir d’aujourd’hui seront créditées.'
        : 'Programme mis en pause. Aucune occurrence manquée ne sera créditée rétroactivement à la reprise.',
    };
  } catch (error) {
    return failure(error, 'Changement d’état impossible.');
  }
}

export async function previewRechargeCatchUpAction(
  id: string,
  occurrenceDate: string,
): Promise<PreviewResult<RechargeCatchUpPreview>> {
  const admin = await requireRechargeAdmin();
  if (!z.string().min(1).safeParse(id).success) return { ok: false, error: 'Identifiant invalide.' };
  if (!dateSchema.safeParse(occurrenceDate).success) return { ok: false, error: 'Date d’occurrence invalide.' };
  try {
    return { ok: true, preview: await previewRechargeCatchUp(actorOf(admin), id, occurrenceDate) };
  } catch (error) {
    const result = failure(error, 'Aperçu du rattrapage impossible.');
    return { ok: false, error: result.error!, code: result.code };
  }
}

/**
 * Rattrapage explicite : complète uniquement les écritures manquantes du lot
 * gelé. Un aperçu hashé est obligatoire ; aucune personne entrée après
 * l'occurrence n'est ajoutée.
 */
export async function catchUpRechargeAction(
  id: string,
  occurrenceDate: string,
  previewHash: string,
  reason?: string,
): Promise<RechargeResult> {
  const admin = await requireRechargeAdmin();
  if (!z.string().min(1).safeParse(id).success) return { ok: false, error: 'Identifiant invalide.' };
  if (!dateSchema.safeParse(occurrenceDate).success) return { ok: false, error: 'Date d’occurrence invalide.' };
  if (!previewHashSchema.safeParse(previewHash).success) {
    return { ok: false, error: 'Relancez l’aperçu du rattrapage avant de confirmer.', code: 'preview_stale' };
  }
  const parsedReason = reasonSchema.safeParse(reason);
  if (!parsedReason.success) return { ok: false, error: parsedReason.error.issues[0]?.message ?? 'Motif invalide.' };
  try {
    const outcome = await catchUpRechargeOccurrence(
      actorOf(admin),
      id,
      occurrenceDate,
      previewHash,
      parsedReason.data ?? null,
    );
    revalidatePath('/admin/recharges');
    return {
      ok: true,
      message: `Rattrapage du ${occurrenceDate} : ${outcome.posted} crédit(s) ajouté(s), ${outcome.skipped} ignoré(s), ${outcome.failed} échec(s).`,
    };
  } catch (error) {
    return failure(error, 'Rattrapage impossible.');
  }
}
