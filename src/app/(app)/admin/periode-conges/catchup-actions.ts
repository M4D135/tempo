'use server';
import { z } from 'zod';
import { revalidatePath } from 'next/cache';
import { requireUser } from '@/server/auth';
import { DomainError } from '@/server/services/errors';
import { applyAccrualCatchup, previewAccrualCatchup } from '@/server/services/accrual-catchup';

const selection = z.object({ fromMonth: z.string(), toMonth: z.string(), userId: z.string().optional(), leaveTypeId: z.string().optional() }).strict();
export async function previewAccrualCatchupAction(value: unknown) {
  const actor = await requireUser();
  const parsed = selection.safeParse(value);
  if (!parsed.success) return { error: 'Vérifiez la sélection du rattrapage.' };
  try { return { preview: await previewAccrualCatchup(actor, parsed.data) }; }
  catch (error) { if (error instanceof DomainError) return { error: error.message }; throw error; }
}
export async function applyAccrualCatchupAction(value: unknown, approval: unknown) {
  const actor = await requireUser();
  const parsed = selection.safeParse(value);
  const confirmed = z.object({ hash: z.string(), environment: z.string(), confirmed: z.boolean() }).strict().safeParse(approval);
  if (!parsed.success || !confirmed.success) return { error: 'Vérifiez la confirmation du rattrapage.' };
  try {
    const result = await applyAccrualCatchup(actor, parsed.data, confirmed.data);
    revalidatePath('/admin/periode-conges');
    revalidatePath('/soldes');
    return { result };
  } catch (error) { if (error instanceof DomainError) return { error: error.message }; throw error; }
}
