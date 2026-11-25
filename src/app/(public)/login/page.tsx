import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Fingerprint } from 'lucide-react';
import { getSessionUser } from '@/server/auth';
import { bindOidcConfigurationToTenant, resolveOidcConfiguration } from '@/server/oidc';
import { TempoWordmark } from '@/components/logo';
import { EnvironmentSwitcher } from '@/components/environment-switcher';
import { Alert, Card } from '@/components/ui';
import { currentRuntimeEnvironment } from '@/server/runtime-environment';
import { LegalTextLinks } from '@/components/legal-text';
import { getPublicLegalTextLinks } from '@/server/services/legal-texts';
import { isFirstRunPending } from '@/server/services/first-run-setup';
import { LoginForm } from './login-form';

export const metadata: Metadata = { title: 'Connexion' };

const SSO_MESSAGES: Record<string, string> = {
  inactive: 'La connexion SSO n’est pas configurée sur cette instance.',
  provider: 'Le fournisseur de connexion a signalé une erreur. Réessayez.',
  missing_code: 'Réponse de connexion incomplète. Recommencez depuis le début.',
  state: 'Session de connexion SSO invalide ou expirée. Recommencez.',
  exchange: 'L’échange du code de connexion a échoué. Réessayez.',
  no_id_token: 'Le fournisseur n’a pas renvoyé d’identité vérifiable.',
  no_email: 'Aucune adresse email dans l’identité renvoyée : le compte ne peut pas être rapproché.',
  email_unverified: 'L’adresse email renvoyée par le fournisseur n’est pas vérifiée.',
  unknown_account: 'Aucun compte Tempo actif ne correspond à cette identité. Contactez votre administrateur.',
  bad_signature: 'La signature de l’identité renvoyée est invalide.',
  bad_issuer: 'L’émetteur de l’identité renvoyée est inattendu.',
  bad_audience: 'L’identité renvoyée vise une autre application.',
  expired: 'La connexion a expiré côté fournisseur. Réessayez.',
  bad_nonce: 'Réponse SSO suspectée de rejeu. Recommencez.',
  unavailable: 'Le fournisseur de connexion est indisponible. Réessayez plus tard.',
  rate_limited: 'Trop de tentatives de connexion SSO depuis cette adresse. Réessayez dans une minute.',
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ sso?: string | string[]; espace?: string | string[]; installation?: string | string[] }>;
}) {
  const user = await getSessionUser();
  if (user) redirect('/accueil');
  // Instance vierge armée par l'exploitant : personne ne peut encore se
  // connecter, la seule page utile est l'assistant de première installation.
  if (await isFirstRunPending()) redirect('/premiere-installation');
  const environment = currentRuntimeEnvironment();
  const params = await searchParams;
  const ssoCode = typeof params.sso === 'string' ? params.sso : null;
  const ssoMessage = ssoCode ? SSO_MESSAGES[ssoCode] ?? SSO_MESSAGES.unavailable : null;
  const sso = (await bindOidcConfigurationToTenant(await resolveOidcConfiguration())) !== null;
  // Constat R3 : textes publics liés depuis l'entrée principale des salariés.
  const legalLinks = await getPublicLegalTextLinks(params.espace);

  return (
    <main className="min-h-screen bg-bg flex flex-col items-center justify-center px-4 py-12">
      <div className="w-full max-w-md space-y-6 fade-up">
        <div className="flex justify-center">
          <Link href="/" aria-label="Retour à l’accueil">
            <TempoWordmark className="h-11" />
          </Link>
        </div>
        <Card className="p-7 space-y-6">
          <div className="space-y-1 text-center">
            <div className="mb-4 flex justify-center">
              <EnvironmentSwitcher environment={environment} />
            </div>
            <h1 className="text-xl font-semibold tracking-tight">Bon retour parmi nous</h1>
            <p className="text-sm text-muted">Connectez-vous pour gérer vos congés.</p>
            {environment === 'dev' && (
              <p className="pt-2 text-xs font-semibold text-solar">
                Environnement DEV isolé — les changements n’affectent pas la production.
              </p>
            )}
            {environment === 'staging' && (
              <p className="pt-2 text-xs font-semibold text-solar">
                Environnement STAGING — validation avant production, données de test.
              </p>
            )}
          </div>

          {ssoMessage && <Alert level="danger">{ssoMessage}</Alert>}
          {params.installation === 'terminee' && (
            <Alert level="success" title="Tempo est prêt">
              Connectez-vous avec l’adresse email et le mot de passe que vous venez de choisir.
            </Alert>
          )}

          {sso && (
            <>
              <a
                href="/api/auth/oidc/start"
                className="press inline-flex h-12 w-full items-center justify-center gap-2.5 rounded-control border border-line bg-raised text-sm font-medium hover:border-primary/45"
              >
                <Fingerprint className="h-4.5 w-4.5 text-primary-ink" aria-hidden />
                Se connecter avec le SSO de l’organisation
              </a>
              <div className="flex items-center gap-3" aria-hidden>
                <span className="h-px flex-1 bg-line" />
                <span className="text-xs text-faint">ou par mot de passe</span>
                <span className="h-px flex-1 bg-line" />
              </div>
            </>
          )}

          <LoginForm allowHandle={environment === 'dev'} />
        </Card>
        <p className="text-center text-sm text-muted">
          Pas encore de compte ?{' '}
          <Link href="/demande-compte" className="text-primary-ink font-medium hover:underline">
            Demander un accès
          </Link>
        </p>
        <p className="text-center text-xs text-faint">
          Mot de passe oublié ? Contactez votre administrateur — il peut vous générer
          un mot de passe provisoire en quelques secondes.
        </p>
        <LegalTextLinks links={legalLinks} className="justify-center gap-x-4 gap-y-1 text-xs text-faint" linkClassName="inline-flex min-h-11 items-center" />
      </div>
    </main>
  );
}
