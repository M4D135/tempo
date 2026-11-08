// Infrastructure globale : réservée à l'administrateur plateforme sur PROD.
// Aucun argument shell ni nom d'unité libre ne vient du navigateur.
import { execFile } from 'node:child_process';
import type { SafeUser } from '@/server/auth';
import { db } from '@/server/db';
import { audit } from './audit';
import { DomainError } from './errors';
import { JOB_SCHEDULES, type JobName } from '@/server/domain/job-schedule';
import { parseTimerStates, scheduledJob, timerCommand, type TimerState } from '@/server/domain/scheduled-tasks';

export function systemdTaskControlAvailable(): boolean {
  return process.env.TEMPO_ENV === 'prod' && process.env.TEMPO_JOB_CONTROL === 'systemd' && process.platform === 'linux';
}

async function systemctl(args: string[]): Promise<string> {
  if (!systemdTaskControlAvailable()) throw new DomainError('unavailable', 'Le pilotage est disponible sur la production du VPS uniquement.', 503);
  const uid = process.getuid?.();
  if (uid === undefined) throw new DomainError('unavailable', 'Gestionnaire de tâches indisponible.', 503);
  const runtime = `/run/user/${uid}`;
  try {
    const stdout = await new Promise<string>((resolve, reject) => execFile('/usr/bin/systemctl', args, {
        timeout: 10_000, maxBuffer: 128 * 1024,
        env: { ...process.env, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`, LC_ALL: 'C' },
      }, (error, stdout) => { if (error) reject(error); else resolve(stdout); }));
    return stdout;
  } catch {
    throw new DomainError('task_control_failed', 'Le gestionnaire de tâches n’a pas confirmé le changement. Actualisez l’état avant de réessayer.', 503);
  }
}

/** État réel, jamais une déduction depuis l'absence d'exécution JobRun. */
export async function readTimerStates(): Promise<TimerState[]> {
  return parseTimerStates(await systemctl(['--user', 'show', '--no-pager',
    '--property=Id,LoadState,ActiveState,UnitFileState',
    ...Object.values(JOB_SCHEDULES).map((value) => `${value.unit}.timer`)]));
}

async function assertOperator(actor: SafeUser) {
  const current = await db.user.findFirst({
    where: { id: actor.id, organizationId: actor.organizationId, isSuperAdmin: true, status: 'ACTIVE', deletedAt: null },
    select: { id: true },
  });
  if (!current) throw new DomainError('forbidden', 'Ce réglage est réservé à l’administrateur de la plateforme.', 403);
}

export async function getScheduledTasks(actor: SafeUser) {
  await assertOperator(actor);
  if (!systemdTaskControlAvailable()) return { available: false as const, tasks: [] };
  return { available: true as const, tasks: await readTimerStates() };
}

export async function setScheduledTask(actor: SafeUser, input: {
  job: string; enabled: boolean; expectedEnabled: boolean; expectedActive: boolean; confirmed: boolean;
}): Promise<void> {
  await assertOperator(actor);
  let job: JobName;
  try { job = scheduledJob(input.job); } catch { throw new DomainError('invalid_job', 'Tâche inconnue.', 422); }
  if ([input.enabled, input.expectedEnabled, input.expectedActive, input.confirmed].some((value) => typeof value !== 'boolean')) {
    throw new DomainError('invalid_input', 'Réglage invalide.', 422);
  }
  if (input.enabled && !input.confirmed) throw new DomainError('confirmation_required', 'Confirmez l’activation de cette tâche.', 422);
  if (input.enabled && job === 'backup-offsite') throw new DomainError('not_configured', 'Les sauvegardes sont limitées au VPS.', 422);
  if (!systemdTaskControlAvailable()) throw new DomainError('unavailable', 'Pilotage indisponible dans cet environnement.', 503);
  const operationId = crypto.randomUUID();
  // Intention durable avant l'effet externe : même si le processus est interrompu,
  // une opération à vérifier reste visible dans l'audit. systemd fait foi.
  const event = { organizationId: actor.organizationId, actorId: actor.id, subjectType: 'ScheduledTask', subjectId: job };
  await audit({ ...event, action: 'scheduled_task.requested', data: { operationId, enabled: input.enabled } });
  try {
    await db.$transaction(async (tx) => {
      // Verrou global infrastructure, partagé par les administrateurs plateforme.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(194805, 1)`;
      const state = (await readTimerStates()).find((state) => state.job === job)!;
      if (!state.available) throw new DomainError('unavailable', 'Cette tâche n’est pas installée ou reste verrouillée sur le serveur.', 503);
      if (state.enabled !== input.expectedEnabled || state.active !== input.expectedActive) {
        throw new DomainError('conflict', 'L’état a changé. Actualisez la page avant de réessayer.', 409);
      }
      await systemctl(timerCommand(job, input.enabled));
      const after = (await readTimerStates()).find((state) => state.job === job)!;
      if (after.enabled !== input.enabled || after.active !== input.enabled) throw new DomainError('state_mismatch', 'Le serveur n’a pas confirmé l’état demandé.', 503);
      await audit({ ...event, action: 'scheduled_task.changed', data: { operationId, enabled: after.enabled, active: after.active } }, tx);
    }, { timeout: 40_000, maxWait: 5_000 });
  } catch (error) {
    await audit({ ...event, action: 'scheduled_task.unconfirmed', data: { operationId } });
    throw error;
  }
}
