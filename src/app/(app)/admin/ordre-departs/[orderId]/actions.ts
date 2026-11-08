'use server';

import { revalidatePath } from 'next/cache';
import { requireUser } from '@/server/auth';
import { checkPermission } from '@/server/acl/engine';
import { DomainError } from '@/server/services/errors';
import {
  archiveDepartureOrder,
  publishDepartureOrder,
  recordIndividualInformation,
  updateDepartureOrderEntries,
} from '@/server/services/departure-orders';

export type EntriesFormState = { ok?: true; error?: string; values?: Record<string, string> };
export type PublishFormState = { ok?: true; error?: string; values?: Record<string, string> };
export type RecordFormState = { ok?: true; error?: string; values?: Record<string, string> };
export type ArchiveFormState = { ok?: true; error?: string; values?: Record<string, string> };

const formValues = (formData: FormData) => Object.fromEntries([...formData.entries()].map(([key, value]) => [key, String(value)]));

async function requireActor() {
  const user = await requireUser();
  if (!(await checkPermission(user.id, 'departureorder.manage'))) {
    throw new DomainError('forbidden', 'Consigner l’ordre des départs demande le droit correspondant.', 403);
  }
  return user;
}

export async function updateEntriesAction(_previous: EntriesFormState, formData: FormData): Promise<EntriesFormState> {
  const values = formValues(formData);
  const refuse = (error: string): EntriesFormState => ({ error, values });
  try {
    const user = await requireActor();
    const orderId = values.orderId ?? '';
    const expectedVersion = Number(values.expectedVersion ?? '');
    if (!orderId || !Number.isInteger(expectedVersion) || expectedVersion < 1) return refuse('Décision ou version invalide.');
    const eligibleIds = (values.eligibleRequestIds ?? '').split(',').map((id) => id.trim()).filter(Boolean);
    const entries = eligibleIds
      .filter((id) => values[`include-${id}`] === 'on')
      .map((id) => ({ leaveRequestId: id, position: Number(values[`position-${id}`] ?? '') }));
    await updateDepartureOrderEntries(user, orderId, expectedVersion, entries);
    revalidatePath(`/admin/ordre-departs/${orderId}`);
    return { ok: true };
  } catch (error) {
    if (error instanceof DomainError) return refuse(error.message);
    throw error;
  }
}

export async function publishDepartureOrderAction(_previous: PublishFormState, formData: FormData): Promise<PublishFormState> {
  const values = formValues(formData);
  const refuse = (error: string): PublishFormState => ({ error, values });
  try {
    const user = await requireActor();
    const orderId = values.orderId ?? '';
    const expectedVersion = Number(values.expectedVersion ?? '');
    if (!orderId || !Number.isInteger(expectedVersion) || expectedVersion < 1) return refuse('Décision ou version invalide.');
    await publishDepartureOrder(user, orderId, expectedVersion, values.confirm === 'on');
    revalidatePath(`/admin/ordre-departs/${orderId}`);
    return { ok: true };
  } catch (error) {
    if (error instanceof DomainError) return refuse(error.message);
    throw error;
  }
}

export async function recordIndividualInformationAction(_previous: RecordFormState, formData: FormData): Promise<RecordFormState> {
  const values = formValues(formData);
  const refuse = (error: string): RecordFormState => ({ error, values });
  try {
    const user = await requireActor();
    const orderId = values.orderId ?? '';
    const expectedVersion = Number(values.expectedVersion ?? '');
    const entryId = values.entryId ?? '';
    if (!orderId || !entryId || !Number.isInteger(expectedVersion) || expectedVersion < 1) return refuse('Décision, ligne ou version invalide.');
    await recordIndividualInformation(user, orderId, expectedVersion, entryId, values.informedOn ?? '');
    revalidatePath(`/admin/ordre-departs/${orderId}`);
    return { ok: true };
  } catch (error) {
    if (error instanceof DomainError) return refuse(error.message);
    throw error;
  }
}

export async function archiveDepartureOrderAction(_previous: ArchiveFormState, formData: FormData): Promise<ArchiveFormState> {
  const values = formValues(formData);
  const refuse = (error: string): ArchiveFormState => ({ error, values });
  try {
    const user = await requireActor();
    const orderId = values.orderId ?? '';
    const expectedVersion = Number(values.expectedVersion ?? '');
    if (!orderId || !Number.isInteger(expectedVersion) || expectedVersion < 1) return refuse('Décision ou version invalide.');
    if (values.confirm !== 'on') return refuse('Confirmez l’archivage de cette décision.');
    await archiveDepartureOrder(user, orderId, expectedVersion);
    revalidatePath(`/admin/ordre-departs/${orderId}`);
    return { ok: true };
  } catch (error) {
    if (error instanceof DomainError) return refuse(error.message);
    throw error;
  }
}
