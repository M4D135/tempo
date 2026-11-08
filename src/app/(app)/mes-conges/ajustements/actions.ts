'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { isValidISODate } from '@/lib/dates';
import { requireUser } from '@/server/auth';
import { createBalanceAdjustmentRequest } from '@/server/services/balance-adjustments';
import { DomainError } from '@/server/services/errors';

const requestSchema = z.object({
  leaveTypeId: z.string().min(1),
  effectiveDate: z.string().refine(isValidISODate, "Date d'effet invalide."),
  quantity: z.coerce.number(),
  reason: z.string().trim().min(3, 'Expliquez la correction demandée.').max(500),
  clientRequestId: z.string().regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    'Identifiant de soumission invalide.',
  ),
});

export type BalanceAdjustmentActionResult =
  | { ok: true; requestId: string }
  | { ok: false; error: string };

export async function createBalanceAdjustmentAction(
  rawInput: z.input<typeof requestSchema>,
): Promise<BalanceAdjustmentActionResult> {
  const user = await requireUser();
  const parsed = requestSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? 'Saisie invalide.',
    };
  }
  try {
    const request = await createBalanceAdjustmentRequest(user, parsed.data);
    revalidatePath('/mes-conges');
    revalidatePath('/mes-conges/ajustements');
    revalidatePath('/validations');
    return { ok: true, requestId: request.id };
  } catch (error) {
    if (error instanceof DomainError) return { ok: false, error: error.message };
    throw error;
  }
}
