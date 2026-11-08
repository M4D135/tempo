'use server';

import { revalidatePath } from 'next/cache';
import { requirePermission } from '@/server/acl/engine';
import { updatePolicy, runRetentionPurge } from '@/server/services/retention';
import { DomainError } from '@/server/services/errors';

/** Constat U3 : refus rendu dans l'état du formulaire, saisie conservée. */
export type RetentionFormState = { ok?: true; error?: string; values?: Record<string, string> };

export async function save(_previous: RetentionFormState, formData: FormData): Promise<RetentionFormState> {
  const values = Object.fromEntries([...formData.entries()].map(([key, value]) => [key, String(value)]));
  try {
    const user = await requirePermission('retention.manage');
    const organizationId = values.organizationId ?? '';
    if (organizationId !== user.organizationId) {
      throw new DomainError('forbidden', 'Organisation invalide.', 403);
    }
    const config = {
      notificationsDays: Number(values.notificationsDays ?? 365),
      auditDays: Number(values.auditDays ?? 1825),
      archivedRequestsDays: Number(values.archivedRequestsDays ?? 730),
      messagesDays: Number(values.messagesDays ?? 365),
      accountRequestsDays: Number(values.accountRequestsDays ?? 365),
      operationsDays: Number(values.operationsDays ?? 1825),
    };
    await updatePolicy(organizationId, config, user.id);
    revalidatePath('/admin/retention');
    return { ok: true };
  } catch (error) {
    if (error instanceof DomainError) return { error: error.message, values };
    throw error;
  }
}

export type PurgeActionState =
  | { status: 'idle' }
  | { status: 'success'; message: string }
  | { status: 'error'; message: string };

export async function purge(
  _previousState: PurgeActionState,
  formData: FormData,
): Promise<PurgeActionState> {
  try {
    const user = await requirePermission('retention.manage');
    const organizationId = String(formData.get('organizationId') ?? '');
    if (organizationId !== user.organizationId) {
      throw new DomainError('forbidden', 'Organisation invalide.', 403);
    }
    if (String(formData.get('confirmation') ?? '') !== 'PURGER') {
      throw new DomainError('confirmation_required', 'Saisissez PURGER pour confirmer la suppression.', 422);
    }
    const result = await runRetentionPurge(organizationId);
    const total = Object.values(result.purged).reduce((sum, count) => sum + count, 0);
    revalidatePath('/admin/retention');
    return {
      status: 'success',
      message: `${total.toLocaleString('fr-FR')} ligne${total > 1 ? 's' : ''} supprimée${total > 1 ? 's' : ''}.`,
    };
  } catch (error) {
    if (error instanceof DomainError) return { status: 'error', message: error.message };
    throw error;
  }
}
