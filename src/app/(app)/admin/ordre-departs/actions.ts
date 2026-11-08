'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { checkPermission } from '@/server/acl/engine';
import { DomainError } from '@/server/services/errors';
import { createDepartureOrder } from '@/server/services/departure-orders';

export type CreateFormState = { ok?: true; error?: string; values?: Record<string, string> };

const formValues = (formData: FormData) => Object.fromEntries([...formData.entries()].map(([key, value]) => [key, String(value)]));

export async function createDepartureOrderAction(_previous: CreateFormState, formData: FormData): Promise<CreateFormState> {
  const values = formValues(formData);
  const refuse = (error: string): CreateFormState => ({ error, values });
  const user = await requireUser();
  if (!(await checkPermission(user.id, 'departureorder.manage'))) return refuse('Consigner l’ordre des départs demande le droit correspondant.');

  const parsed = z.object({
    teamId: z.string().min(1),
    periodStart: z.string().min(1),
    periodEnd: z.string().min(1),
    criteria: z.string().min(1).max(2000),
    consultationReference: z.string().optional(),
    clientRequestId: z.string().uuid(),
  }).safeParse(values);
  if (!parsed.success) return refuse('Vérifiez l’équipe, la période, les critères et la référence.');

  try {
    await createDepartureOrder(user, {
      teamId: parsed.data.teamId,
      periodStart: parsed.data.periodStart,
      periodEnd: parsed.data.periodEnd,
      criteria: parsed.data.criteria.trim(),
      consultationReference: parsed.data.consultationReference?.trim() || null,
      clientRequestId: parsed.data.clientRequestId,
    });
  } catch (error) {
    if (error instanceof DomainError) return refuse(error.message);
    throw error;
  }

  revalidatePath('/admin/ordre-departs');
  return { ok: true };
}
