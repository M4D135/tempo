import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { requirePageUser } from '@/server/auth';
import { db } from '@/server/db';
import { Alert, Card, PageHeader } from '@/components/ui';
import { DomainError } from '@/server/services/errors';
import { inspectEnvironmentReset } from '@/server/services/environment-reset';
import { ResetControls } from './reset-controls';

export const metadata: Metadata = { title: 'Remise à zéro de l’environnement' };

export default async function EnvironmentResetPage() {
  const session = await requirePageUser();
  const actor = await db.user.findFirst({
    where: { id: session.id, organizationId: session.organizationId, isSuperAdmin: true, status: 'ACTIVE', deletedAt: null },
    select: { id: true, organizationId: true },
  });
  if (!actor) redirect('/accueil');
  let inspection: Awaited<ReturnType<typeof inspectEnvironmentReset>> | null = null;
  let error = '';
  try {
    const state = await inspectEnvironmentReset({ actor });
    inspection = {
      readiness: state.readiness, disabledReason: state.disabledReason,
      target: { environment: state.target.environment, databaseName: state.target.databaseName,
        organizationId: state.target.organizationId, organizationLabel: state.target.organizationLabel },
      retainedAdmin: { id: state.retainedAdmin.id, login: state.retainedAdmin.login, displayName: state.retainedAdmin.displayName },
      counts: { users: state.counts.users, activity: state.counts.activity, files: state.counts.files, identitySubjects: state.counts.identitySubjects },
      identityEffect: state.identityEffect, planDigest: state.planDigest, firstConfirmation: state.firstConfirmation,
      validitySeconds: state.validitySeconds,
    };
  }
  catch (cause) {
    error = cause instanceof DomainError ? cause.message : 'État de l’environnement indisponible. Aucune préparation ne peut être créée pour le moment.';
  }

  return <div className="space-y-5">
    <PageHeader title="Remise à zéro de l’environnement" backHref="/admin" backLabel="Administration"
      subtitle="Préparer une opération de maintenance exceptionnelle, en conservant un seul administrateur." />
    <Card>
      <p className="text-sm text-fg">Cette préparation n’efface aucune donnée. Une commande d’exploitation distincte vérifiera la sauvegarde et sa restauration avant toute suppression.</p>
      <p className="mt-2 text-sm text-muted">L’exécution rend temporairement cet environnement indisponible. Aucun effacement n’est déclenché à l’ouverture de cette page.</p>
    </Card>
    {inspection ? <ResetControls inspection={inspection} /> : <Alert level="warning">{error}</Alert>}
  </div>;
}
