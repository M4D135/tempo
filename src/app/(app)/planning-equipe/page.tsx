import type { Metadata } from 'next';
import Link from 'next/link';
import { requirePageUser } from '@/server/auth';
import { getTeamPlanningWorkspace, listPlanningTeams } from '@/server/services/team-planning';
import { addDays, diffDays, isValidISODate, todayISO } from '@/lib/dates';
import { Alert, Card, EmptyState, PageHeader } from '@/components/ui';
import { PlanningWorkspace } from './planning-workspace';

export const metadata: Metadata = { title: 'Planning d’équipe' };
export default async function TeamPlanningPage({ searchParams }: { searchParams: Promise<{ equipe?: string; debut?: string; fin?: string; scenarios?: string; page?: string; archives?: string; periode?: string }> }) {
  const user = await requirePageUser();
  const params = await searchParams;
  const teams = await listPlanningTeams(user);
  const teamId = teams.find((team) => team.id === params.equipe)?.id ?? (teams.find((team) => team.id === user.primaryTeamId) ?? teams[0])?.id;
  const today = todayISO(user.timezone);
  const requestedStart = params.debut && isValidISODate(params.debut) ? params.debut : today;
  const requestedEnd = params.fin && isValidISODate(params.fin) ? params.fin : addDays(requestedStart, 13);
  const invalidRange = (!!params.debut && !isValidISODate(params.debut)) || (!!params.fin && !isValidISODate(params.fin)) || requestedEnd < requestedStart || diffDays(requestedStart, requestedEnd) > 61;
  const start = invalidRange ? today : requestedStart;
  const end = invalidRange ? addDays(today, 13) : requestedEnd;
  if (!teamId) return <div><PageHeader title="Planning d’équipe" /><EmptyState title="Aucun planning accessible" description="Votre responsable peut vous rattacher à une équipe et publier vos horaires ici." /></div>;
  const workspace = await getTeamPlanningWorkspace(user, teamId, start, end, { search: params.scenarios, page: Number(params.page), status: params.archives === '1' ? 'ARCHIVED' : 'DRAFT', periodOnly: params.periode === '1' });
  return <div className="mx-auto max-w-7xl space-y-5">
    <PageHeader title="Planning d’équipe" subtitle="Horaires publiés, cycles et continuité d’activité réunis au même endroit." actions={workspace.canManage && <Link href={`/admin/equipes/${teamId}/organisation`} className="inline-flex h-10 items-center rounded-control border border-line bg-raised px-4 text-sm font-medium">Organisation de l’équipe</Link>} />
    {invalidRange && <Alert level="warning">Choisissez une période de 1 à 62 jours, avec une fin après le début. Les 14 prochains jours sont affichés en attendant.</Alert>}
    <Card><form className="flex flex-wrap items-end gap-3">
      <label className="grid gap-1 text-sm">Équipe<select name="equipe" defaultValue={teamId} className="h-10 rounded-control border border-line bg-raised px-3">{teams.map((team) => <option value={team.id} key={team.id}>{team.name}</option>)}</select></label>
      <label className="grid gap-1 text-sm">Du<input name="debut" type="date" defaultValue={start} className="h-10 rounded-control border border-line bg-raised px-3" /></label>
      <label className="grid gap-1 text-sm">Au<input name="fin" type="date" min={start} max={addDays(start, 61)} defaultValue={end} className="h-10 rounded-control border border-line bg-raised px-3" /></label>
      <button className="h-10 rounded-control bg-primary px-4 text-sm font-medium text-primary-fg">Afficher</button>
    </form></Card>
    <PlanningWorkspace key={`${teamId}:${workspace.start}:${workspace.end}:${workspace.draftQuery.search}:${workspace.draftQuery.page}:${workspace.draftQuery.status}:${workspace.draftQuery.periodOnly}`} data={workspace} tomorrow={addDays(today, 1)} />
  </div>;
}
