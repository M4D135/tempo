import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { requirePageUser } from '@/server/auth';
import { checkPermission } from '@/server/acl/engine';
import { PageHeader } from '@/components/ui';
import { listMyTeams } from '@/server/services/team-assignment';
import { TeamAssignmentManager } from './team-assignment-manager';

export const metadata: Metadata = { title: 'Mes équipes' };

export default async function MyTeamsPage() {
  const user = await requirePageUser();
  const allowed = await checkPermission(user.id, 'team.assign.self');
  if (!allowed) redirect('/accueil');

  const { mine, coManaged, memberOf, unclaimed, incoming, outgoing, candidates } =
    await listMyTeams(user);

  return (
    <div className="space-y-5">
      <PageHeader
        backHref="/pilotage"
        backLabel="Pilotage"
        title="Mes équipes"
        subtitle="Prenez les équipes orphelines, cédez-les à un autre manager, gardez la main sur votre périmètre."
      />
      <TeamAssignmentManager
        mine={mine}
        coManaged={coManaged}
        memberOf={memberOf}
        unclaimed={unclaimed}
        incoming={incoming}
        outgoing={outgoing}
        candidates={candidates}
      />
    </div>
  );
}
