'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { db } from '@/server/db';
import { requireUser } from '@/server/auth';
import { checkPermission } from '@/server/acl/engine';
import { audit } from '@/server/services/audit';
import { DomainError } from '@/server/services/errors';
import { updateLeavePeriod } from '@/server/services/leave-period';
import { todayISO } from '@/lib/dates';

/** Constat U3 : refus rendus dans l'état du formulaire, saisie conservée,
 * jamais une exception vers l'écran d'erreur. */
export type PeriodFormState = { ok?: true; error?: string; values?: Record<string, string> };
const formValues = (formData: FormData) => Object.fromEntries([...formData.entries()].map(([key, value]) => [key, String(value)]));

export async function updateLeavePeriodAction(_previous: PeriodFormState, formData: FormData): Promise<PeriodFormState> {
  const values = formValues(formData);
  const refuse = (error: string): PeriodFormState => ({ error, values });
  const user = await requireUser();
  if (!(await checkPermission(user.id, 'leaveperiod.manage'))) return refuse('Régler la période de congés demande le droit correspondant.');
  const result = z.object({
    startMonth: z.coerce.number().int().min(1).max(12),
    startDay: z.coerce.number().int().min(1).max(31),
    inactivityProjectionMonths: z.coerce.number().int().min(1).max(12),
    confirmPeriodChange: z.literal('on').optional(),
  }).safeParse(values);
  if (!result.success) return refuse('L’alerte sans congé se règle de 1 à 12 mois.');
  const parsed = result.data;
  try {
    await updateLeavePeriod(user, { ...parsed, confirmPeriodChange: parsed.confirmPeriodChange === 'on' });
  } catch (error) {
    if (error instanceof DomainError) return refuse(error.message);
    throw error;
  }
  revalidatePath('/admin/periode-conges');
  return { ok: true };
}

export async function updateAccrualPolicyAction(_previous: PeriodFormState, formData: FormData): Promise<PeriodFormState> {
  const values = formValues(formData);
  const refuse = (error: string): PeriodFormState => ({ error, values });
  const user = await requireUser();
  if (!(await checkPermission(user.id, 'accrual.manage'))) return refuse('Régler l’acquisition demande le droit correspondant.');
  const result = z.object({
    policyId: z.string().min(1),
    // Constat L12 : le grand livre est au demi-jour ; un taux de 2,3 ferait
    // échouer chaque écriture mensuelle.
    accrualRate: z.coerce.number().min(0).max(31).refine((value) => Math.round(value * 2) === value * 2, 'Le taux mensuel se saisit par pas de 0,5 jour.'),
    validFrom: z.iso.date(),
    validTo: z.union([z.literal(''), z.iso.date()]),
    confirmValidity: z.literal('on').optional(),
  }).safeParse(values);
  if (!result.success) return refuse(result.error.issues[0]?.message.startsWith('Le taux') ? result.error.issues[0].message : 'Vérifiez le taux (0 à 31 jours, par pas de 0,5) et les dates de validité.');
  const parsed = result.data;
  // Constat L8 : cette validité est celle de TOUTE la politique du type. Une
  // période qui exclut aujourd'hui fait refuser les absences hors période.
  const today = todayISO(user.timezone);
  if ((parsed.validFrom > today || (parsed.validTo && parsed.validTo < today)) && !parsed.confirmValidity) {
    return refuse('Cette période de validité exclut aujourd’hui : les absences hors période seront refusées. Cochez la confirmation pour l’enregistrer.');
  }
  const policy = await db.leavePolicy.findFirst({
    where: { id: parsed.policyId, leaveType: { organizationId: user.organizationId } },
  });
  if (!policy) return refuse('Cette politique n’existe plus : rechargez la page.');
  await db.leavePolicy.update({
    where: { id: policy.id },
    data: {
      accrualRate: parsed.accrualRate || null,
      validFrom: parsed.validFrom,
      validTo: parsed.validTo || null,
    },
  });
  await audit({
    organizationId: user.organizationId,
    actorId: user.id,
    action: 'policy.accrual.update',
    subjectType: 'leave_policy',
    subjectId: policy.id,
    data: { accrualRate: parsed.accrualRate, validFrom: parsed.validFrom, validTo: parsed.validTo || null },
  });
  revalidatePath('/admin/periode-conges');
  return { ok: true };
}
