import Link from 'next/link';
import type { Metadata } from 'next';
import { requirePageUser } from '@/server/auth';
import { Card, PageHeader, Alert } from '@/components/ui';
import { defaultExchangePeriod, getShiftExchangeDashboard, listShiftExchangeTeams } from '@/server/services/shift-exchanges';
import { DomainError } from '@/server/services/errors';
import { TeamPlanningError } from '@/server/domain/team-planning';
import { ExchangesBoard } from './exchanges-board';

export const metadata: Metadata = { title: 'Remplacements et échanges' };
export default async function ExchangesPage({ searchParams }: { searchParams: Promise<{ equipe?: string; debut?: string; fin?: string; creneau?: string }> }) {
  const actor = await requirePageUser();
  const params = await searchParams;
  const teams = await listShiftExchangeTeams(actor);
  const teamId = typeof params.equipe === 'string' ? params.equipe : (teams.find((team) => team.id === actor.primaryTeamId) ?? teams[0])?.id;
  const period = defaultExchangePeriod(actor);
  const start = typeof params.debut === 'string' ? params.debut : period.start;
  const end = typeof params.fin === 'string' ? params.fin : period.end;
  let data;
  let error: string | undefined;
  if (teamId) try { data = await getShiftExchangeDashboard(actor, { teamId, start, end }); }
  catch (cause) { if (cause instanceof DomainError || cause instanceof TeamPlanningError) error = cause.message; else throw cause; }
  const field = 'min-h-11 min-w-0 rounded-control border border-line bg-raised px-3 text-sm';
  return <div className="mx-auto max-w-4xl space-y-5">
    <PageHeader title="Remplacements et échanges" subtitle="Adaptez les créneaux publiés avec des disponibilités vérifiées et des accords explicites."
      actions={<Link href={`/planning-equipe${teamId ? `?equipe=${encodeURIComponent(teamId)}` : ''}`} className="text-sm font-medium text-primary-ink hover:underline">Revenir au planning</Link>} />
    {teams.length > 0 ? <form className="grid min-w-0 gap-3 sm:grid-cols-[1fr_1fr_1fr_auto]">
      <label className="grid min-w-0 gap-1 text-sm">Équipe<select name="equipe" defaultValue={teamId} className={field}>{teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}</select></label>
      <label className="grid min-w-0 gap-1 text-sm">Du<input type="date" name="debut" defaultValue={start} className={field} required /></label>
      <label className="grid min-w-0 gap-1 text-sm">Au<input type="date" name="fin" defaultValue={end} className={field} required /></label>
      <button type="submit" className="min-h-11 self-end rounded-control bg-primary px-4 text-sm font-medium text-primary-fg">Afficher</button>
    </form> : <Card><p className="text-sm text-muted">Aucune équipe ou aucun planning ne vous est encore attribué.</p></Card>}
    {error && <Alert level="danger">{error}</Alert>}
    {data && <ExchangesBoard key={`${teamId}:${start}:${end}`} data={data} actorId={actor.id} initialShiftId={params.creneau} />}
  </div>;
}
