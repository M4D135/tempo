'use client';

import { useActionState } from 'react';
import { useRouter } from 'next/navigation';
import type { TimerState } from '@/server/domain/scheduled-tasks';
import { changeTask } from './actions';

export function RefreshTasks() {
  const router = useRouter();
  return <button type="button" className="text-sm underline" onClick={() => router.refresh()}>Actualiser l’état</button>;
}

export function TaskControl({ task, label }: { task: TimerState; label: string }) {
  const [result, action, pending] = useActionState(changeTask, {});
  const disabling = task.enabled || task.active;
  if (!task.available || (task.job === 'backup-offsite' && !disabling)) return <p className="text-sm text-muted">Activation indisponible.</p>;
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="job" value={task.job} />
      <input type="hidden" name="enabled" value={String(!disabling)} />
      <input type="hidden" name="expectedEnabled" value={String(task.enabled)} />
      <input type="hidden" name="expectedActive" value={String(task.active)} />
      {!disabling && <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" name="confirmation" value="yes" required disabled={pending} className="mt-1 accent-primary" />
        <span>J’active « {label} ». Un passage manqué peut être exécuté dès l’activation.</span>
      </label>}
      <button type="submit" disabled={pending} className="rounded-control border border-line px-4 py-2 text-sm font-medium hover:bg-sunken disabled:opacity-50">
        {pending ? 'Modification…' : disabling ? 'Désactiver la planification' : 'Activer la planification'}
      </button>
      {result.error && <p role="alert" className="text-sm text-danger">{result.error}</p>}
      {result.ok && <p role="status" className="text-sm text-muted">État confirmé par le serveur.</p>}
    </form>
  );
}
