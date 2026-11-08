import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { requirePageUser } from '@/server/auth';
import { getFeatureConfiguration, listFeatureConfigurationScopes } from '@/server/services/feature-configuration';
import { Button, Card, PageHeader } from '@/components/ui';
import { FeatureSettings } from './feature-settings';

export const metadata: Metadata = { title: 'Fonctionnalités' };
export default async function FeatureSettingsPage({ searchParams }: { searchParams: Promise<{ teamId?: string }> }) {
  const actor = await requirePageUser();
  const scopes = await listFeatureConfigurationScopes(actor);
  if (!scopes.canManageOrganization && !scopes.teams.length) redirect('/admin');
  const query = await searchParams;
  const teamId = query.teamId || (scopes.canManageOrganization ? undefined : scopes.teams[0]?.id);
  const data = await getFeatureConfiguration(actor, { teamId });
  return <div className="space-y-5">
    <PageHeader backHref="/admin" backLabel="Administration" title="Fonctionnalités" subtitle="Choisissez les outils utiles à l’entreprise, puis adaptez chaque équipe. Les données et les dossiers engagés restent conservés." />
    <Card className="space-y-3">
      <form method="get" className="flex flex-wrap items-end gap-3">
        <div className="grid min-w-0 flex-1 gap-1.5 text-sm font-medium"><label htmlFor="feature-scope">Périmètre des réglages</label><select id="feature-scope" name="teamId" defaultValue={teamId ?? ''} className="h-11 w-full rounded-control border border-line bg-raised px-3">
          {scopes.canManageOrganization && <option value="">Toute l’entreprise</option>}
          {scopes.teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
        </select></div>
        <Button variant="secondary">Afficher les réglages</Button>
      </form>
      <p className="text-xs text-muted">Les choix d’équipe héritent de l’entreprise. Une équipe peut désactiver un outil ; son activation reste soumise au choix de l’entreprise et aux droits de chaque personne.</p>
    </Card>
    {teamId && <Link href={`/admin/equipes/${teamId}/configuration`} className="inline-flex min-h-10 items-center rounded-control border border-primary/25 bg-primary-soft px-4 text-sm font-medium text-primary-ink">Configuration guidée de cette équipe</Link>}
    <FeatureSettings key={data.team?.id ?? 'organization'} data={data} />
  </div>;
}
