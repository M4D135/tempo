import type { Metadata } from 'next';
import Link from 'next/link';
import { requirePageUser } from '@/server/auth';
import { getTeamRotationGroups } from '@/server/services/team-rotation-groups';
import { getFeatureState } from '@/server/services/feature-configuration';
import { addDays, todayISO } from '@/lib/dates';
import { PageHeader } from '@/components/ui';
import { RotationGroups } from './rotation-groups';

export const metadata: Metadata = { title: 'Groupes de rotation' };

export default async function RotationGroupsPage({ params }: { params: Promise<{ teamId: string }> }) {
  const actor = await requirePageUser();
  const { teamId } = await params;
  const data = await getTeamRotationGroups(actor, teamId);
  const features = await getFeatureState(actor.organizationId, { teamId });
  return <div className="mx-auto max-w-7xl space-y-6">
    <PageHeader title="Groupes de rotation" subtitle={`${data.team.name} · Préparez les groupes, leur décalage et leurs périodes de travail.`} backHref={`/admin/equipes/${teamId}/organisation`} backLabel="Organisation de l’équipe" actions={<><Link href={`/admin/equipes/${teamId}/configuration?step=rotations`} className="inline-flex min-h-10 items-center rounded-control border border-primary/25 bg-primary-soft px-4 text-sm font-medium text-primary-ink">Configuration guidée</Link><Link href={`/planning-equipe?equipe=${encodeURIComponent(teamId)}`} className="inline-flex min-h-10 items-center rounded-control border border-line bg-raised px-4 text-sm font-medium">Ouvrir le planning</Link></>} />
    <RotationGroups data={data} enabled={features.enabled.rotation_groups} tomorrow={addDays(todayISO(actor.timezone), 1)} />
  </div>;
}
