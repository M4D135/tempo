'use server';

import { AuthError, requireUser } from '@/server/auth';
import { db } from '@/server/db';
import { DomainError } from '@/server/services/errors';
import { audit } from '@/server/services/audit';
import {
  inspectEnvironmentReset,
  prepareEnvironmentReset,
  cancelEnvironmentReset,
  getEnvironmentResetStatus,
} from '@/server/services/environment-reset';

export type ResetInspection = Awaited<ReturnType<typeof inspectEnvironmentReset>>;
export type ResetRequestStatus = Awaited<ReturnType<typeof getEnvironmentResetStatus>>;
export type ResetPrepared = Pick<Awaited<ReturnType<typeof prepareEnvironmentReset>>, 'requestId' | 'expiresAt' | 'nonce'>;
export type ResetActionResult<T> = { ok: true; data: T } | { ok: false; error: string; reauthenticate?: boolean };

async function freshActor() {
  const session = await requireUser();
  const actor = await db.user.findFirst({
    where: { id: session.id, organizationId: session.organizationId, isSuperAdmin: true, status: 'ACTIVE', deletedAt: null },
    select: { id: true, organizationId: true },
  });
  if (!actor) throw new DomainError('forbidden', 'Cette préparation est réservée à un super-administrateur actif de cette organisation.', 403);
  return actor;
}

function failure(error: unknown): ResetActionResult<never> {
  if (error instanceof AuthError) return { ok: false, error: error.message, reauthenticate: error.status === 401 };
  if (error instanceof DomainError) return { ok: false, error: error.message };
  // Une erreur Prisma/OS/autorité peut contenir un secret : aucune interpolation.
  return { ok: false, error: 'Opération non confirmée. Actualisez la page pour vérifier son état avant de réessayer.' };
}

function field(form: FormData, name: string, limit: number): string {
  const values = form.getAll(name);
  if (values.length !== 1 || typeof values[0] !== 'string' || !values[0] || values[0].length > limit) {
    throw new DomainError('invalid_input', 'Vérifiez les champs de confirmation et saisissez votre mot de passe actuel.', 422);
  }
  return values[0];
}

function operationId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{8,160}$/.test(value)) {
    throw new DomainError('invalid_input', 'Référence de préparation invalide. Actualisez la page.', 422);
  }
  return value;
}

/** Préparation seulement : aucune capacité SQL, sauvegarde ou suppression web. */
export async function prepareResetAction(form: FormData): Promise<ResetActionResult<ResetPrepared>> {
  let actor: { id: string; organizationId: string } | null = null;
  let delegated = false;
  try {
    actor = await freshActor();
    const input = { actor, password: field(form, 'password', 200),
      confirmation: field(form, 'confirmation', 300), expectedPlanDigest: field(form, 'planDigest', 64) };
    delegated = true;
    const prepared = await prepareEnvironmentReset(input);
    // Liste blanche : pas de ligne DB, hash, preuve d’authentification ou URL.
    return { ok: true, data: { requestId: prepared.requestId, expiresAt: prepared.expiresAt, nonce: prepared.nonce } };
  } catch (error) {
    if (actor && !delegated) {
      await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'environment.reset_refused',
        subjectType: 'organization', subjectId: actor.organizationId, data: { code: 'reset_form_invalid' } }).catch(() => {});
    }
    return failure(error);
  }
}

export async function cancelResetAction(requestId: string): Promise<ResetActionResult<ResetRequestStatus>> {
  try {
    const actor = await freshActor();
    await cancelEnvironmentReset({ actor, requestId: operationId(requestId) });
    const status = await getEnvironmentResetStatus({ actor, requestId });
    return { ok: true, data: safeStatus(status) };
  } catch (error) { return failure(error); }
}

export async function resetStatusAction(requestId: string): Promise<ResetActionResult<ResetRequestStatus>> {
  try {
    const actor = await freshActor();
    const status = await getEnvironmentResetStatus({ actor, requestId: operationId(requestId) });
    return { ok: true, data: safeStatus(status) };
  } catch (error) { return failure(error); }
}

function safeStatus(status: ResetRequestStatus): ResetRequestStatus {
  return { requestId: status.requestId, status: status.status, expiresAt: status.expiresAt, completedAt: status.completedAt };
}
