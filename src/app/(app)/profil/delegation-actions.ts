'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { db } from '@/server/db';
import { requireUser } from '@/server/auth';
import { checkPermission } from '@/server/acl/engine';
import { audit } from '@/server/services/audit';
import { addDays, civilDateStartInTimeZone } from '@/lib/dates';

const schema = z.object({
  delegateId: z.string().min(1),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
});

/** Constat U3 : un refus revient dans l'état du formulaire, avec la saisie,
 * au lieu de jeter vers l'écran d'erreur. */
export type DelegationFormState = { ok?: true; error?: string; values?: { delegateId: string; startDate: string; endDate: string } };

export async function createDelegationAction(_previous: DelegationFormState, formData: FormData): Promise<DelegationFormState> {
  const values = { delegateId: String(formData.get('delegateId') ?? ''), startDate: String(formData.get('startDate') ?? ''), endDate: String(formData.get('endDate') ?? '') };
  const refuse = (error: string): DelegationFormState => ({ error, values });
  const user = await requireUser();
  if (!(await checkPermission(user.id, 'delegation.manage.self'))) return refuse('Vous ne pouvez pas déléguer vos pré-validations.');
  const parsed = schema.safeParse(values);
  if (!parsed.success || parsed.data.endDate < parsed.data.startDate || parsed.data.delegateId === user.id) {
    return refuse('Choisissez un autre collègue et une période dont la fin suit le début.');
  }
  const delegate = await db.user.findFirst({
    where: { id: parsed.data.delegateId, organizationId: user.organizationId, status: 'ACTIVE' },
  });
  if (!delegate) return refuse('Ce collègue n’est plus disponible : choisissez un autre délégataire.');
  // Défaut F5 : une étape déléguée à quelqu'un qui ne peut pas pré-valider
  // resterait bloquée ; le délégant garde de toute façon la main.
  if (!(await checkPermission(delegate.id, 'request.approve.team')) && !(await checkPermission(delegate.id, 'request.approve.any'))) {
    return refuse('Ce collègue ne peut pas pré-valider de demandes : choisissez un délégataire qui en a le droit.');
  }
  const startsAt = civilDateStartInTimeZone(parsed.data.startDate, user.timezone);
  const endsAt = new Date(
    civilDateStartInTimeZone(addDays(parsed.data.endDate, 1), user.timezone).getTime() - 1,
  );
  const overlap = await db.delegation.findFirst({
    where: { delegatorId: user.id, active: true, startsAt: { lte: endsAt }, endsAt: { gte: startsAt } },
  });
  if (overlap) return refuse('Une délégation active couvre déjà cette période : désactivez-la ou choisissez d’autres dates.');
  const delegation = await db.delegation.create({
    data: { delegatorId: user.id, delegateId: delegate.id, startsAt, endsAt },
  });
  await audit({
    organizationId: user.organizationId,
    actorId: user.id,
    action: 'delegation.create',
    subjectType: 'delegation',
    subjectId: delegation.id,
  });
  revalidatePath('/profil');
  return { ok: true };
}

export async function disableDelegationAction(formData: FormData) {
  const user = await requireUser();
  const id = String(formData.get('id') ?? '');
  const delegation = await db.delegation.findFirst({ where: { id, delegatorId: user.id } });
  // Déjà désactivée ou supprimée par un autre onglet : rien à faire.
  if (!delegation) return;
  await db.delegation.update({ where: { id }, data: { active: false } });
  await audit({
    organizationId: user.organizationId,
    actorId: user.id,
    action: 'delegation.disable',
    subjectType: 'delegation',
    subjectId: id,
  });
  revalidatePath('/profil');
}
