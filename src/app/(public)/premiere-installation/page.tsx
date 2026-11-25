import type { Metadata } from 'next';
import { notFound, redirect } from 'next/navigation';
import { TempoWordmark } from '@/components/logo';
import { SCHOOL_HOLIDAY_ZONES } from '@/server/domain/school-holidays';
import { getFirstRunState } from '@/server/services/first-run-setup';
import { SetupWizard } from './setup-wizard';

export const metadata: Metadata = { title: 'Première installation', robots: { index: false, follow: false } };
// L'état de la porte se lit en base à chaque requête : jamais de rendu figé.
export const dynamic = 'force-dynamic';

/**
 * Assistant de première installation. Il n'existe que si l'exploitant a posé la
 * porte ET que la base est encore vierge : sinon la page est introuvable (porte
 * jamais posée) ou renvoie à la connexion (installation déjà terminée).
 */
export default async function FirstRunSetupPage() {
  const state = await getFirstRunState();
  if (state === 'absent') notFound();
  if (state === 'closed') redirect('/login');
  return (
    <main className="min-h-dvh bg-bg px-4 py-10 sm:py-14">
      <div className="mx-auto w-full max-w-xl space-y-6 fade-up">
        <div className="flex justify-center">
          <TempoWordmark className="h-11" />
        </div>
        <SetupWizard zones={SCHOOL_HOLIDAY_ZONES.map((zone) => ({ id: zone.id, label: zone.label }))} />
        <p className="text-center text-xs leading-relaxed text-faint">
          Cet assistant ne s’ouvre qu’une fois. Dès le premier compte créé, il se ferme
          et Tempo n’accepte plus que les connexions.
        </p>
      </div>
    </main>
  );
}
