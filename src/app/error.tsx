'use client';

// Page d'erreur globale : explique ce qui s'est passé, ce qui est conservé,
// et ce que l'utilisateur peut faire — jamais un « Erreur 500 » sec.

import { useEffect } from 'react';
import { RotateCcw, House } from 'lucide-react';
import { TempoLogo } from '@/components/logo';

export default function GlobalError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  useEffect(() => {
    // Trace côté client uniquement — le serveur journalise déjà de son côté.
    console.error(error);
  }, [error]);

  return (
    <main className="min-h-screen bg-bg flex items-center justify-center px-4">
      <div className="max-w-md text-center space-y-5 fade-up">
        <TempoLogo className="h-14 w-14 mx-auto" />
        <h1 className="text-2xl font-semibold tracking-tight">
          Quelque chose s’est mal passé
        </h1>
        <p className="text-muted">
          La page n’a pas pu être affichée. Si vous veniez d’enregistrer une modification,
          vérifiez son état avant de la soumettre à nouveau. Si le problème persiste, prévenez votre
          administrateur{error.digest ? ` (référence ${error.digest})` : ''}.
        </p>
        <div className="flex justify-center gap-3">
          <button
            type="button"
            // Constat U3 : retry relance réellement la requête (reset re-rendait
            // l'arbre sans rien redemander au serveur).
            onClick={() => retry()}
            className="press inline-flex h-11 px-5 rounded-control bg-primary text-primary-fg text-sm font-medium items-center gap-2"
          >
            <RotateCcw className="h-4 w-4" aria-hidden />
            Recharger la page
          </button>
          <a
            href="/accueil"
            className="press inline-flex h-11 px-5 rounded-control border border-line bg-raised text-sm font-medium items-center gap-2"
          >
            <House className="h-4 w-4" aria-hidden />
            Retour à l’accueil
          </a>
        </div>
      </div>
    </main>
  );
}
