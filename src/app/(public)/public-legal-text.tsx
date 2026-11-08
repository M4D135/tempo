// Constat R3 : pages publiques /confidentialite et /accessibilite. Elles
// n'existent que si l'organisation désignée a publié le texte (sinon 404) ;
// l'organisation est nommée par le code d'espace, comme pour le formulaire de
// demande de compte, ou est l'unique organisation de l'instance.
//
// Relecture croisée de la vague 3 (lots 18 et 19) : ouverte depuis Tempo
// installé, sans bouton Précédent, la page ramène la personne connectée à
// l'application (« retour » borné aux chemins internes, sinon l'accueil) au
// lieu de lui proposer de se connecter ou de demander un accès.

import Link from 'next/link';
import { notFound } from 'next/navigation';
import { TempoWordmark } from '@/components/logo';
import { Card } from '@/components/ui';
import { LegalTextBody } from '@/components/legal-text';
import { PrivacyNoticeSeen } from '@/components/privacy-notice-hint';
import { formatInstant } from '@/lib/format-instant';
import { isSafeInternalPath } from '@/lib/nav-order';
import { getSessionUser } from '@/server/auth';
import { LEGAL_TEXT_PAGES, legalTextHref, type LegalTextKind } from '@/server/domain/legal-texts';
import { getPublicLegalText } from '@/server/services/legal-texts';

export type LegalTextSearchParams = Promise<{ espace?: string | string[]; retour?: string | string[] }>;

/** Rendu partagé des deux pages ; 404 (notFound) quand le texte n'existe pas. */
export async function renderPublicLegalText(kind: LegalTextKind, searchParams: LegalTextSearchParams) {
  const { espace, retour } = await searchParams;
  const published = await getPublicLegalText(kind, espace);
  if (!published) notFound();
  const { organization, text } = published;
  const workspace = encodeURIComponent(organization.slug);
  const signedIn = Boolean(await getSessionUser());
  const appPath = typeof retour === 'string' && isSafeInternalPath(retour) ? retour : '/accueil';
  return (
    <main className="min-h-screen bg-bg px-4 py-12">
      <div className="mx-auto w-full max-w-2xl space-y-6 fade-up">
        <div className="flex justify-center">
          <Link href="/" aria-label="Retour à l’accueil">
            <TempoWordmark className="h-11" />
          </Link>
        </div>
        <Card className="space-y-6 p-6 sm:p-8">
          <header className="space-y-1.5 border-b border-line pb-5">
            <p className="text-sm font-medium text-muted">{organization.name}</p>
            <h1 className="text-2xl font-semibold tracking-tight">{LEGAL_TEXT_PAGES[kind].title}</h1>
            <p className="text-xs text-faint">Dernière mise à jour : {formatInstant(text.updatedAt, organization.timezone, 'long')}</p>
          </header>
          <LegalTextBody body={text.body} />
        </Card>
        <p className="text-center text-xs text-faint">
          Texte rédigé et publié par {organization.name}, sous sa responsabilité.
        </p>
        <nav aria-label="Accès à Tempo" className="flex flex-wrap justify-center gap-x-5 gap-y-1 text-sm text-muted">
          {signedIn ? (
            <Link href={appPath} className="min-h-11 content-center font-medium text-primary-ink hover:underline">Retour à Tempo</Link>
          ) : (
            <>
              <Link href="/login" className="min-h-11 content-center hover:text-fg">Se connecter</Link>
              <Link href={`/demande-compte?espace=${workspace}`} className="min-h-11 content-center hover:text-fg">Demander un accès</Link>
            </>
          )}
        </nav>
      </div>
      {kind === 'privacy' && <PrivacyNoticeSeen href={legalTextHref(kind, organization.slug)} version={text.updatedAt} />}
    </main>
  );
}
