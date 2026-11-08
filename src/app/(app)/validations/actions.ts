'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionId, actionInput, actionVersion } from '@/server/action-input';
import { DomainError } from '@/server/services/errors';
import { cancelRecordedAbsence, decideCancellation, decideRequest } from '@/server/services/leave-requests';
import { decideShortening } from '@/server/services/shortening';
import { decideBalanceAdjustmentRequest } from '@/server/services/balance-adjustments';

type ActionResult = { ok: true } | { ok: false; error: string };

const decisionComment = z.string().max(2000).optional();

function refreshDecisionInbox() {
  revalidatePath('/validations');
  revalidatePath('/pilotage');
  revalidatePath('/accueil');
}

export async function decideAction(
  requestId: string,
  version: number,
  action: 'approve' | 'reject' | 'request_changes',
  comment?: string,
): Promise<ActionResult> {
  const user = await requireUser();
  try {
    const input = actionInput(z.object({ requestId: actionId, version: actionVersion, action: z.enum(['approve', 'reject', 'request_changes']), comment: decisionComment }), { requestId, version, action, comment });
    await decideRequest(user, input.requestId, input.version, input.action, input.comment);
    refreshDecisionInbox();
    revalidatePath(`/validations/${input.requestId}`);
    revalidatePath(`/demandes/${input.requestId}`);
    return { ok: true };
  } catch (e) {
    if (e instanceof DomainError) return { ok: false, error: e.message };
    throw e;
  }
}

export async function decideCancellationAction(
  requestId: string,
  version: number,
  approve: boolean,
  comment?: string,
): Promise<ActionResult> {
  const user = await requireUser();
  try {
    const input = actionInput(z.object({ requestId: actionId, version: actionVersion, approve: z.boolean(), comment: decisionComment }), { requestId, version, approve, comment });
    await decideCancellation(user, input.requestId, input.version, input.approve, input.comment);
    refreshDecisionInbox();
    revalidatePath(`/validations/${input.requestId}`);
    revalidatePath(`/demandes/${input.requestId}`);
    return { ok: true };
  } catch (e) {
    if (e instanceof DomainError) return { ok: false, error: e.message };
    throw e;
  }
}

/**
 * Un responsable ou la RH annule une absence pré-validée d'un collaborateur
 * (y compris passée). Motif obligatoire ; droits revérifiés par le service.
 * La version affichée est exigée : si la demande a changé entre l'affichage et
 * le clic, le serveur refuse (concurrence) au lieu d'écrire à l'aveugle.
 */
export async function cancelRecordedAbsenceAction(
  requestId: string,
  reason: string,
  version: number,
): Promise<ActionResult> {
  const user = await requireUser();
  try {
    const input = actionInput(z.object({ requestId: actionId, reason: z.string().max(2000, 'Le motif est limité à 2 000 caractères.'), version: actionVersion }), { requestId, reason, version });
    await cancelRecordedAbsence(user, input.requestId, input.reason, input.version);
    refreshDecisionInbox();
    revalidatePath(`/validations/${input.requestId}`);
    revalidatePath(`/demandes/${input.requestId}`);
    revalidatePath('/equipe/absences');
    revalidatePath('/calendrier');
    revalidatePath('/mes-conges');
    return { ok: true };
  } catch (e) {
    if (e instanceof DomainError) return { ok: false, error: e.message };
    throw e;
  }
}

export async function decideShorteningAction(
  requestId: string,
  version: number,
  approve: boolean,
  comment?: string,
): Promise<ActionResult> {
  const user = await requireUser();
  try {
    const input = actionInput(z.object({ requestId: actionId, version: actionVersion, approve: z.boolean(), comment: decisionComment }), { requestId, version, approve, comment });
    await decideShortening(user, input.requestId, input.version, input.approve, input.comment);
    refreshDecisionInbox();
    revalidatePath(`/validations/${input.requestId}`);
    revalidatePath(`/demandes/${input.requestId}`);
    return { ok: true };
  } catch (e) {
    if (e instanceof DomainError) return { ok: false, error: e.message };
    throw e;
  }
}

export async function decideBalanceAdjustmentAction(
  requestId: string,
  version: number,
  decision: 'approve' | 'reject',
  comment?: string,
): Promise<ActionResult> {
  const user = await requireUser();
  try {
    const input = actionInput(z.object({ requestId: actionId, version: actionVersion, decision: z.enum(['approve', 'reject']), comment: decisionComment }), { requestId, version, decision, comment });
    await decideBalanceAdjustmentRequest(user, input.requestId, input.version, input.decision, input.comment);
    refreshDecisionInbox();
    revalidatePath(`/validations/ajustements/${input.requestId}`);
    revalidatePath('/mes-conges');
    revalidatePath('/mes-conges/ajustements');
    return { ok: true };
  } catch (e) {
    if (e instanceof DomainError) return { ok: false, error: e.message };
    throw e;
  }
}
