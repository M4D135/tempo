import type { Metadata } from 'next';
import Link from 'next/link';
import { requirePageUser } from '@/server/auth';
import { getTeamPlanningWorkspace, requirePlanningTeam } from '@/server/services/team-planning';
import { addDays, todayISO } from '@/lib/dates';
import { PageHeader } from '@/components/ui';
import { TeamPlanningSettingsForm } from './settings-form';

export const metadata: Metadata = { title: 'Organisation de l’équipe' };
export default async function TeamOrganisationPage({ params }: { params: Promise<{ teamId: string }> }) {
  const actor = await requirePageUser();
  const { teamId: id } = await params;
  const { team } = await requirePlanningTeam(actor, id, 'manage');
  const tomorrow = addDays(todayISO(actor.timezone), 1);
  const data = await getTeamPlanningWorkspace(actor, id, tomorrow, addDays(tomorrow, 13));
  return <div className="mx-auto max-w-6xl space-y-5">
    <PageHeader backHref="/admin/equipes" backLabel="Équipes" title={`Organisation · ${team.name}`} subtitle="Horaires, cycles, postes et besoins de couverture, applicables à partir d’une date choisie."
      actions={<><Link href={`/admin/equipes/${id}/configuration?step=schedule`} className="inline-flex h-10 items-center rounded-control border border-primary/25 bg-primary-soft px-4 text-sm font-medium text-primary-ink">Configuration guidée</Link><Link href={`/admin/equipes/${id}/rotations`} className="inline-flex h-10 items-center rounded-control border border-primary/25 bg-primary-soft px-4 text-sm font-medium text-primary-ink">Groupes de rotation</Link><Link href={`/planning-equipe?equipe=${id}`} className="inline-flex h-10 items-center rounded-control border border-line bg-raised px-4 text-sm font-medium">Ouvrir le planning</Link></>} />
    <TeamPlanningSettingsForm key={`${id}:${data.configVersion}:${data.assignments.map((assignment) => `${assignment.id}:${assignment.version}`).join(',')}`} data={data} tomorrow={tomorrow} />
    <Link href={`/admin/badgeuses?teamId=${id}`} className="inline-flex h-10 items-center rounded-control border border-line bg-raised px-4 text-sm font-medium">Paramètres de la badgeuse de l’équipe</Link>
  </div>;
}
