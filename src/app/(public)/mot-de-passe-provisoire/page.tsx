import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getSessionUser } from '@/server/auth';
import { logoutAction } from '@/app/(public)/login/actions';
import { TempoWordmark } from '@/components/logo';
import { Button, Card } from '@/components/ui';
import { PasswordForm } from '@/app/(app)/profil/password-form';

export const metadata: Metadata = { title: 'Choisir votre mot de passe' };

/** Constat S2 : page dédiée, hors de la garde des pages. Aucune donnée métier
 * n'y est lue ; une fois le mot de passe changé, l'application s'ouvre. */
export default async function TemporaryPasswordPage() {
  const user = await getSessionUser();
  if (!user) redirect('/login');
  if (!user.mustChangePassword) redirect('/accueil');
  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col justify-center px-4 py-10">
      <TempoWordmark className="mb-6 h-7 w-auto" />
      <Card className="p-5 sm:p-8">
        <p className="text-xs font-semibold uppercase tracking-wide text-primary-ink">Sécurisation du compte</p>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight">Choisissez votre mot de passe</h1>
        <p className="mb-6 mt-2 text-sm leading-relaxed text-muted">
          Le mot de passe transmis par l’administrateur est provisoire. Remplacez-le avant de continuer dans Tempo.
        </p>
        <PasswordForm forced />
        <form action={logoutAction} className="mt-6 border-t border-line pt-4">
          <Button type="submit" variant="ghost" size="sm">Se déconnecter</Button>
        </form>
      </Card>
    </main>
  );
}
