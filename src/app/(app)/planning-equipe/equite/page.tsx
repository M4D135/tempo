import Link from 'next/link';
import type { Metadata } from 'next';
import { requirePageUser } from '@/server/auth';
import { Alert, Card, PageHeader } from '@/components/ui';
import { defaultExchangePeriod, getShiftEquity, listShiftExchangeTeams } from '@/server/services/shift-exchanges';
import { DomainError } from '@/server/services/errors';
import { TeamPlanningError } from '@/server/domain/team-planning';

export const metadata: Metadata = { title: 'Répartition des créneaux' };
export default async function EquityPage({ searchParams }: { searchParams: Promise<{ equipe?: string; debut?: string; fin?: string }> }) {
  const actor = await requirePageUser();
  const params = await searchParams;
  const teams = await listShiftExchangeTeams(actor);
  const teamId = typeof params.equipe === 'string' ? params.equipe : (teams.find((team) => team.id === actor.primaryTeamId) ?? teams[0])?.id;
  const period = defaultExchangePeriod(actor);
  const start = typeof params.debut === 'string' ? params.debut : period.start;
  const end = typeof params.fin === 'string' ? params.fin : period.end;
  let rows: Awaited<ReturnType<typeof getShiftEquity>> = [];
  let error: string | undefined;
  if (teamId) try { rows = await getShiftEquity(actor, { teamId, start, end }); }
  catch (cause) { if (cause instanceof DomainError || cause instanceof TeamPlanningError) error = cause.message; else throw cause; }
  const field = 'min-h-11 min-w-0 rounded-control border border-line bg-raised px-3 text-sm';
  return <div className="mx-auto max-w-4xl space-y-5">
    <PageHeader title="Répartition des créneaux" subtitle="Comparez les nuits, les week-ends et la charge prévue pour préparer les prochains ajustements."
      actions={<Link href={`/planning-equipe${teamId ? `?equipe=${encodeURIComponent(teamId)}` : ''}`} className="text-sm font-medium text-primary-ink hover:underline">Revenir au planning</Link>} />
    {teams.length > 0 && <form className="grid min-w-0 gap-3 sm:grid-cols-[1fr_1fr_1fr_auto]">
      <label className="grid min-w-0 gap-1 text-sm">Équipe<select name="equipe" defaultValue={teamId} className={field}>{teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}</select></label>
      <label className="grid min-w-0 gap-1 text-sm">Du<input type="date" name="debut" defaultValue={start} className={field} required /></label>
      <label className="grid min-w-0 gap-1 text-sm">Au<input type="date" name="fin" defaultValue={end} className={field} required /></label>
      <button type="submit" className="min-h-11 self-end rounded-control bg-primary px-4 text-sm font-medium text-primary-fg">Afficher</button>
    </form>}
    {error ? <Alert level="danger">{error}</Alert> : <Card aria-label="Répartition du planning">
      <p className="mb-4 text-sm text-muted">Créneaux publiés, rattachés à leur date de début. Période de 366 jours maximum. Les heures excluent les pauses prévues. Une nuit recouvre au moins 3 h de la plage 22 h–6 h ; un créneau de week-end touche un samedi ou un dimanche. Un créneau couvert par une absence confirmée n’est pas compté. La période de chacun commence au plus tôt au premier paramétrage de l’équipe et, en cycle, à sa première affectation. La charge est rapportée aux cycles datés ou au rythme bureau actuel, hors absences confirmées et fériés configurés ; ce repère ne représente pas un contrat de travail. Un rythme incomplet est signalé.</p>
      {rows.length === 0 ? <p className="text-sm text-muted">Aucun créneau publié ni membre à comparer sur cette période.</p> : <div className="overflow-x-auto">
        <table className="w-full text-left text-sm"><caption className="sr-only">Charge prévue par membre de l’équipe</caption>
          <thead className="border-b border-line text-xs text-muted"><tr><th scope="col" className="py-3 pr-3">Personne</th><th scope="col" className="px-3 py-3">Créneaux</th><th scope="col" className="px-3 py-3">Heures prévues</th><th scope="col" className="px-3 py-3">Charge / rythme</th><th scope="col" className="px-3 py-3">Nuits</th><th scope="col" className="py-3 pl-3">Week-ends</th></tr></thead>
          <tbody>{rows.map((row) => <tr key={row.userId} className="border-b border-line last:border-0"><th scope="row" className="py-3 pr-3 font-medium">{row.name}</th><td className="px-3 py-3 tabular">{row.shifts}</td><td className="px-3 py-3 tabular">{(row.minutes / 60).toLocaleString('fr-FR', { maximumFractionDigits: 2 })}</td><td className="px-3 py-3 tabular">{row.loadRatio === null ? 'Rythme à renseigner' : `${Math.round(row.loadRatio * 100)} %`}</td><td className="px-3 py-3 tabular">{row.nights}{row.nightsPer100Hours !== null && <span className="block text-xs text-muted">{row.nightsPer100Hours.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} / 100 h de rythme</span>}</td><td className="py-3 pl-3 tabular">{row.weekends}</td></tr>)}</tbody>
        </table>
      </div>}
    </Card>}
  </div>;
}
