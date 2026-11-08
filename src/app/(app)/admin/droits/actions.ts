'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { checkPermission } from '@/server/acl/engine';
import { DomainError } from '@/server/services/errors';
import { createLeaveEntitlementCase } from '@/server/services/leave-entitlements';

export type CreateFormState = { ok?: true; error?: string; values?: Record<string, string> };

const formValues = (formData: FormData) => Object.fromEntries([...formData.entries()].map(([key, value]) => [key, String(value)]));

export async function createLeaveEntitlementCaseAction(_previous: CreateFormState, formData: FormData): Promise<CreateFormState> {
  const values = formValues(formData);
  const refuse = (error: string): CreateFormState => ({ error, values });
  const user = await requireUser();
  if (!(await checkPermission(user.id, 'leaveentitlement.manage'))) return refuse('Ouvrir les dossiers de droits demande le droit correspondant.');

  const parsed = z.object({
    kind: z.enum(['SICK_CARRYOVER', 'SPLITTING']),
    userId: z.string().min(1),
    leaveTypeId: z.string().min(1),
    sourcePeriodStart: z.string().min(1),
    quantity: z.coerce.number(),
    basis: z.string().min(1).max(1000),
    returnDate: z.string().optional(),
    informationDate: z.string().optional(),
    deadlineDate: z.string().optional(),
    clientRequestId: z.string().uuid(),
  }).safeParse(values);
  if (!parsed.success) return refuse('Vérifiez la personne, le type, la nature, l’exercice, la quantité et la justification.');

  const optional = (value?: string) => value && value.trim() ? value.trim() : null;
  try {
    await createLeaveEntitlementCase(user, {
      kind: parsed.data.kind,
      userId: parsed.data.userId,
      leaveTypeId: parsed.data.leaveTypeId,
      sourcePeriodStart: parsed.data.sourcePeriodStart,
      quantity: parsed.data.quantity,
      basis: parsed.data.basis.trim(),
      returnDate: optional(parsed.data.returnDate),
      informationDate: optional(parsed.data.informationDate),
      deadlineDate: optional(parsed.data.deadlineDate),
      clientRequestId: parsed.data.clientRequestId,
    });
  } catch (error) {
    if (error instanceof DomainError) return refuse(error.message);
    throw error;
  }

  revalidatePath('/admin/droits');
  return { ok: true };
}
