'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { checkPermission } from '@/server/acl/engine';
import { DomainError } from '@/server/services/errors';
import { updateLeaveRules } from '@/server/services/leave-rules';

export type RulesFormState = { ok?: true; error?: string; values?: Record<string, string> };
const formValues = (formData: FormData) => Object.fromEntries([...formData.entries()].map(([key, value]) => [key, String(value)]));

export async function updateLeaveRulesAction(_previous: RulesFormState, formData: FormData): Promise<RulesFormState> {
  const values = formValues(formData);
  const refuse = (error: string): RulesFormState => ({ error, values });
  const user = await requireUser();
  if (!(await checkPermission(user.id, 'leaverules.manage'))) return refuse('Définir les règles de congés demande le droit correspondant.');
  const result = z.object({
    sickCarryoverRegime: z.enum(['NOT_DEFINED', 'LEGAL_DEFAULT', 'AGREEMENT']),
    sickCarryoverReference: z.string().optional(),
    splittingRegime: z.enum(['NOT_DEFINED', 'LEGAL_DEFAULT', 'AGREEMENT']),
    splittingReference: z.string().optional(),
    departureOrderRegime: z.enum(['NOT_DEFINED', 'LEGAL_DEFAULT', 'AGREEMENT']),
    departureOrderReference: z.string().optional(),
    dayUnit: z.enum(['UNKNOWN', 'OUVRABLES', 'OUVRES']),
    confirm: z.literal('on').optional(),
  }).safeParse(values);
  if (!result.success) return refuse('Vérifiez les régimes, l’unité de décompte et les références.');
  const parsed = result.data;
  const input = {
    sickCarryover: { regime: parsed.sickCarryoverRegime, reference: parsed.sickCarryoverReference?.trim() || null },
    splitting: { regime: parsed.splittingRegime, reference: parsed.splittingReference?.trim() || null },
    departureOrder: { regime: parsed.departureOrderRegime, reference: parsed.departureOrderReference?.trim() || null },
    dayUnit: parsed.dayUnit,
    confirm: parsed.confirm === 'on',
  };
  try {
    await updateLeaveRules(user, input);
  } catch (error) {
    if (error instanceof DomainError) return refuse(error.message);
    throw error;
  }
  revalidatePath('/admin/regles-conges');
  return { ok: true };
}
