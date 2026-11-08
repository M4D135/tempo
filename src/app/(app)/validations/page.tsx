import type { Metadata } from 'next';
import { requirePageUser } from '@/server/auth';
import { getEffectivePermissions } from '@/server/acl/engine';
import { getDecisionInbox } from '@/server/services/decision-inbox';
import { DecisionInbox } from '@/components/decision-inbox';
import { Alert, PageHeader } from '@/components/ui';

export const metadata: Metadata = { title: 'Pré-validations' };

export default async function ApprovalsPage() {
  const user = await requirePageUser();
  const permissions = await getEffectivePermissions(user.id);
  const inbox = await getDecisionInbox(user, permissions);
  return (
    <div className="space-y-5">
      <PageHeader title="Pré-validations" subtitle={inbox.total === 0
        ? 'Rien à traiter — tout est à jour.'
        : `${inbox.total} décision${inbox.total > 1 ? 's' : ''} en attente · ${inbox.urgent} à traiter rapidement.`} />
      <Alert level="info">Tempo prépare le planning d’équipe. La décision définitive reste enregistrée dans l’outil officiel RH.</Alert>
      <DecisionInbox data={inbox} />
    </div>
  );
}
