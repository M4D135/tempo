'use server';

import { revalidatePath } from 'next/cache';
import { requireUser } from '@/server/auth';
import { setScheduledTask } from '@/server/services/scheduled-tasks';
import { DomainError } from '@/server/services/errors';

export type TaskControlResult = { ok?: boolean; error?: string };
export async function changeTask(_previous: TaskControlResult, form: FormData): Promise<TaskControlResult> {
  const actor = await requireUser();
  try {
    const boolean = (key: string) => {
      const value = form.get(key);
      if (value !== 'true' && value !== 'false') throw new DomainError('invalid_input', 'Réglage invalide.', 422);
      return value === 'true';
    };
    await setScheduledTask(actor, {
      job: String(form.get('job') ?? ''), enabled: boolean('enabled'),
      expectedEnabled: boolean('expectedEnabled'), expectedActive: boolean('expectedActive'),
      confirmed: form.get('confirmation') === 'yes',
    });
    revalidatePath('/admin/taches'); revalidatePath('/admin');
    return { ok: true };
  } catch (error) {
    if (error instanceof DomainError) return { error: error.message };
    return { error: 'Changement non confirmé. Actualisez la page pour consulter l’état réel.' };
  }
}
