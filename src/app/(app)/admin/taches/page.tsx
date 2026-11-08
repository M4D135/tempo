import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { requirePageUser } from '@/server/auth';
import { PageHeader, Card, Alert } from '@/components/ui';
import { JOB_SCHEDULES } from '@/server/domain/job-schedule';
import { TASK_EFFECTS, TASK_CADENCES } from '@/server/domain/scheduled-tasks';
import { getScheduledTasks } from '@/server/services/scheduled-tasks';
import { TaskControl, RefreshTasks } from './task-control';

export const metadata: Metadata = { title: 'Tâches automatiques' };
export default async function ScheduledTasksPage() {
  const actor = await requirePageUser();
  if (!actor.isSuperAdmin) redirect('/accueil');
  const result = await getScheduledTasks(actor).catch(() => null);
  return <div className="space-y-5">
    <PageHeader title="Tâches automatiques" backHref="/admin" backLabel="Administration"
      subtitle="Sauvegardes, maintenance et traitements planifiés de toute la plateforme. Vous choisissez quand les activer." />
    <p className="text-sm text-muted">Une installation n’active aucune tâche. Désactiver la planification empêche les prochains passages et ne coupe pas une exécution déjà en cours.</p>
    <RefreshTasks />
    {!result?.available ? <Alert level="warning">{result === null ? 'État du serveur indisponible. Réessayez avant toute modification.' : 'Le pilotage des tâches est disponible sur la production du VPS.'}</Alert> :
      <div className="grid gap-4 lg:grid-cols-2">{result.tasks.map((task) => <Card key={task.job} className="space-y-3">
        <h2 className="font-semibold">{JOB_SCHEDULES[task.job].label}</h2>
        <p className="text-sm text-muted">{TASK_EFFECTS[task.job]}</p>
        <p className="text-sm font-medium">{!task.available ? 'Indisponible' : task.enabled && task.active ? 'Planification active' : !task.enabled && !task.active ? 'Désactivée' : 'État partiel — à vérifier'}</p>
        <p className="text-xs text-muted">{TASK_CADENCES[task.job]}, heure de Paris. Un court délai aléatoire peut s’ajouter.</p>
        <TaskControl task={task} label={JOB_SCHEDULES[task.job].label} />
      </Card>)}</div>}
  </div>;
}
