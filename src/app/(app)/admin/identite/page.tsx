import type { Metadata } from 'next';
import { Card, PageHeader, Alert } from '@/components/ui';
import { requirePageAllPermissions } from '@/server/page-guards';
import { identityTransitionSummary } from '@/server/services/identity-admin';
import { identityConfigSummary } from '@/server/identity/config';
import { currentRuntimeEnvironment } from '@/server/runtime-environment';
import { AuthorityProbeButton, DevAdminProvisionButton } from './identity-controls';

export const metadata: Metadata = { title: 'Identité commune' };

export default async function IdentityPage() {
  const user = await requirePageAllPermissions(['user.manage', 'role.manage']);
  const environment = currentRuntimeEnvironment();
  const config = identityConfigSummary();
  const state = await identityTransitionSummary(user.organizationId, { probe: true });

  const modeLabel = state.mode === 'shared'
    ? (state.host ? 'Partagée — cet environnement détient le magasin des identités' : 'Partagée — client de l’environnement principal')
    : 'Locale — chaque environnement garde ses propres comptes';

  return (
    <div className="space-y-5">
      <PageHeader
        backHref="/admin"
        backLabel="Administration"
        title="Identité commune"
        subtitle="Comptes et mots de passe partagés entre l’environnement principal et l’environnement de test. Les données métier, les droits et les soldes restent propres à chaque environnement."
      />

      {config.mode === 'shared' && config.tokensDuplicated && (
        <Alert level="danger">
          Les jetons de lecture et d’écriture de l’autorité sont identiques : les mutations
          d’identité sont désactivées jusqu’à la correction de la configuration.
        </Alert>
      )}
      {config.mode === 'shared' && !config.clientTokenConfigured && (
        <Alert level="danger">
          Aucun jeton d’autorité n’est configuré dans cet environnement : la connexion partagée
          est indisponible. Aucun repli local n’est proposé, hors le compte admin local de
          développement.
        </Alert>
      )}

      <Card>
        <h3 className="text-sm font-semibold text-fg mb-3">État de l’autorité</h3>
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 text-sm">
          <div className="flex justify-between gap-4 border-b border-line py-1.5">
            <dt className="text-muted">Mode</dt>
            <dd className="text-right text-fg">{modeLabel}</dd>
          </div>
          <div className="flex justify-between gap-4 border-b border-line py-1.5">
            <dt className="text-muted">Comptes de l’organisation</dt>
            <dd className="text-fg">{state.totalAccounts.toLocaleString('fr-FR')}</dd>
          </div>
          <div className="flex justify-between gap-4 border-b border-line py-1.5">
            <dt className="text-muted">Rattachés à une identité partagée</dt>
            <dd className="text-fg">{state.linkedAccounts.toLocaleString('fr-FR')}</dd>
          </div>
          <div className="flex justify-between gap-4 border-b border-line py-1.5">
            <dt className="text-muted">Non rattachés</dt>
            <dd className="text-fg">{state.unlinkedAccounts.toLocaleString('fr-FR')}</dd>
          </div>
          {state.mode === 'shared' && !state.host && (
            <div className="flex justify-between gap-4 border-b border-line py-1.5">
              <dt className="text-muted">Autorité</dt>
              <dd className="text-fg">
                {state.authorityReachable === null ? 'Non testée' : state.authorityReachable ? 'Joignable' : 'Injoignable'}
              </dd>
            </div>
          )}
        </dl>
        {state.mode === 'shared' && (
          <p className="mt-3 text-xs leading-relaxed text-muted">
            Un compte non rattaché ne peut pas se connecter tant qu’il n’a pas été rattaché à une
            identité de l’environnement principal. Le rattachement s’appuie sur une preuve
            d’authentification de l’autorité, jamais sur la seule égalité d’une adresse email.
          </p>
        )}
        <div className="mt-4">
          <AuthorityProbeButton />
        </div>
      </Card>

      <Card>
        <h3 className="text-sm font-semibold text-fg mb-3">Comptes non rattachés</h3>
        {state.unlinkedSample.length === 0 ? (
          <p className="text-sm text-muted">
            {state.totalAccounts === 0
              ? 'Aucun compte dans cette organisation.'
              : 'Tous les comptes de cette organisation sont rattachés à une identité partagée.'}
          </p>
        ) : (
          <ul className="space-y-1.5 text-sm">
            {state.unlinkedSample.map((account) => (
              <li key={account.id} className="flex items-center justify-between gap-3 border-b border-line pb-1.5">
                <span className="text-fg">{account.displayName}</span>
                <span className="text-xs text-faint">
                  Dernière activité : {new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium' }).format(account.updatedAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
        {state.unlinkedAccounts > state.unlinkedSample.length && (
          <p className="mt-2 text-xs text-muted">
            {state.unlinkedAccounts - state.unlinkedSample.length} autre(s) compte(s) non rattaché(s), liste limitée aux dix premiers.
          </p>
        )}
      </Card>

      {environment === 'dev' && (
        <Card>
          <h3 className="text-sm font-semibold text-fg mb-3">Compte admin local de développement</h3>
          <p className="text-sm text-muted mb-3">
            Identifiant « {config.devAdminLogin} ». Ce compte reste utilisable même lorsque
            l’autorité partagée est injoignable ; il n’existe aucun équivalent dans les autres
            environnements et aucune élévation automatique n’est pratiquée.
          </p>
          <DevAdminProvisionButton />
        </Card>
      )}
    </div>
  );
}
