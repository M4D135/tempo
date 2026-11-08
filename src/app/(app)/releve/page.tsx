import type { Metadata } from 'next';
import { requirePageUser } from '@/server/auth';
import { getShiftHandoverWorkspace, listShiftHandoverTeams } from '@/server/services/shift-handovers';
import { isValidISODate, todayISO } from '@/lib/dates';
import { Alert, Button, Card, EmptyState, PageHeader } from '@/components/ui';
import { DomainError } from '@/server/services/errors';
import { HandoverBoard } from './handover-board';

export const metadata: Metadata = { title: 'Cahier de relève' };
export default async function HandoverPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const actor = await requirePageUser();
  const [params, teams] = await Promise.all([searchParams, listShiftHandoverTeams(actor)]);
  const date = typeof params.date === 'string' && isValidISODate(params.date) ? params.date : todayISO(actor.timezone);
  const teamId = typeof params.teamId === 'string' ? params.teamId : (teams.find((team) => team.id === actor.primaryTeamId) ?? teams[0])?.id;
  let data: Awaited<ReturnType<typeof getShiftHandoverWorkspace>> | null = null;
  let error: string | null = null;
  if (teamId) {
    try { data = await getShiftHandoverWorkspace(actor, teamId, date); }
    catch (failure) { if (failure instanceof DomainError) error = failure.message; else throw failure; }
  }
  return <div className="space-y-6">
    <PageHeader title="Cahier de relève" subtitle="Les consignes, incidents et actions à transmettre au prochain service. Chaque publication garde sa version et ses lectures confirmées." />
    {teams.length > 0 && <Card><form method="get" className="flex flex-wrap items-end gap-3" aria-label="Choisir la relève"><label className="grid gap-1 text-sm">Équipe<select name="teamId" defaultValue={teamId} className="min-h-11 rounded-control border border-line bg-raised px-3">{teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}</select></label><label className="grid gap-1 text-sm">Journée de service<input required name="date" type="date" defaultValue={date} className="min-h-11 rounded-control border border-line bg-raised px-3" /></label><Button variant="secondary">Afficher</Button></form></Card>}
    {error && <Alert level="danger">{error}</Alert>}
    {data ? <HandoverBoard key={`${data.team.id}:${date}`} data={data} /> : !error && <EmptyState title="Aucune équipe accessible" description="Votre responsable doit vous rattacher à une équipe ou vous attribuer un planning publié." />}
  </div>;
}
