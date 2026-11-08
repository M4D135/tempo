'use server';

import { revalidatePath } from 'next/cache';
import { requireUser } from '@/server/auth';
import { checkPermission } from '@/server/acl/engine';
import { DomainError } from '@/server/services/errors';
import { cancelLeaveEntitlementCase, decideLeaveEntitlementCase } from '@/server/services/leave-entitlements';

export type DecideFormState = { ok?: true; error?: string; values?: Record<string, string> };
export type CancelFormState = { ok?: true; error?: string; values?: Record<string, string> };

const formValues = (formData: FormData) => Object.fromEntries([...formData.entries()].map(([key, value]) => [key, String(value)]));

export async function decideLeaveEntitlementCaseAction(_previous: DecideFormState, formData: FormData): Promise<DecideFormState> {
  const values = formValues(formData);
  const refuse = (error: string): DecideFormState => ({ error, values });
  try {
    const user = await requireUser();
    if (!(await checkPermission(user.id, 'leaveentitlement.decide'))) return refuse('Décider des dossiers de droits demande le droit correspondant.');
    const caseId = values.caseId ?? '';
    const expectedVersion = Number(values.expectedVersion ?? '');
    if (!caseId || !Number.isInteger(expectedVersion) || expectedVersion < 1) return refuse('Dossier ou version invalide.');
    const rightsRaw = values.rightsAlreadyCarried;
    const rightsAlreadyCarried = rightsRaw === 'true' ? true : rightsRaw === 'false' ? false : null;
    await decideLeaveEntitlementCase(user, caseId, expectedVersion, {
      decision: values.decision,
      rightsAlreadyCarried,
      comment: values.comment ?? '',
      confirm: values.confirm === 'on',
    });
    revalidatePath(`/admin/droits/${caseId}`);
    return { ok: true };
  } catch (error) {
    if (error instanceof DomainError) return refuse(error.message);
    throw error;
  }
}

export async function cancelLeaveEntitlementCaseAction(_previous: CancelFormState, formData: FormData): Promise<CancelFormState> {
  const values = formValues(formData);
  const refuse = (error: string): CancelFormState => ({ error, values });
  try {
    const user = await requireUser();
    if (!(await checkPermission(user.id, 'leaveentitlement.manage'))) return refuse('Ouvrir les dossiers de droits demande le droit correspondant.');
    const caseId = values.caseId ?? '';
    const expectedVersion = Number(values.expectedVersion ?? '');
    if (!caseId || !Number.isInteger(expectedVersion) || expectedVersion < 1) return refuse('Dossier ou version invalide.');
    if (values.confirm !== 'on') return refuse('Confirmez l’annulation du dossier.');
    await cancelLeaveEntitlementCase(user, caseId, expectedVersion);
    revalidatePath(`/admin/droits/${caseId}`);
    return { ok: true };
  } catch (error) {
    if (error instanceof DomainError) return refuse(error.message);
    throw error;
  }
}
