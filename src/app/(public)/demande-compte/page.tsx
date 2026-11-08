import type { Metadata } from 'next';
import Link from 'next/link';
import { TempoWordmark } from '@/components/logo';
import { Card } from '@/components/ui';
import { AccountRequestForm } from './request-form';
import { LegalTextLinks } from '@/components/legal-text';
import { getPublicLegalTextLinks } from '@/server/services/legal-texts';

export const metadata: Metadata = { title: 'Demander un compte' };

export default async function AccountRequestPage({
  searchParams,
}: {
  searchParams: Promise<{ espace?: string }>;
}) {
  const { espace = '' } = await searchParams;
  // Constat R3 : textes publiés par l'organisation désignée comme le fera le
  // formulaire (code d'espace de l'URL, sinon l'unique organisation).
  const legalLinks = await getPublicLegalTextLinks(espace.slice(0, 64));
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
            <h1 className="text-xl font-semibold tracking-tight">Demander un accès</h1>
            <p className="text-sm text-muted">
              Dites-nous qui vous êtes — un administrateur valide chaque compte.
            </p>
          </div>
          <AccountRequestForm initialWorkspace={espace.slice(0, 64)} />
          {legalLinks.length > 0 && (
            <div className="space-y-1 border-t border-line pt-4 text-center text-xs text-muted">
              <p>Avant d’envoyer vos informations, consultez les textes de l’organisation :</p>
              <LegalTextLinks links={legalLinks} className="justify-center gap-x-4" linkClassName="inline-flex min-h-11 items-center font-medium text-primary-ink underline underline-offset-2" />
            </div>
          )}
        </Card>
        <p className="text-center text-sm text-muted">
          Déjà un compte ?{' '}
          <Link href="/login" className="text-primary-ink font-medium hover:underline">
            Se connecter
          </Link>
        </p>
      </div>
    </main>
  );
}
