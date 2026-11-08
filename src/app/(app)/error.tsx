'use client';

// Erreur dans une page de l'application (constat U3) : la coquille (menu,
// en-tête) reste en place ; seule la zone de contenu affiche l'erreur et
// propose de réessayer réellement (retry) ou de revenir à l'accueil.

import { useEffect } from 'react';
import { House, RotateCcw } from 'lucide-react';

export default function AppError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <div role="alert" className="mx-auto max-w-xl space-y-4 rounded-card border border-line bg-raised p-6 text-center">
      <h1 className="text-xl font-semibold tracking-tight">Cette page n’a pas pu s’afficher</h1>
      <p className="text-sm text-muted">
        Vérifiez votre connexion puis réessayez. Si vous veniez d’enregistrer une modification, vérifiez
        son état avant de la refaire. Si le problème persiste, prévenez votre administrateur
        {error.digest ? ` (référence ${error.digest})` : ''}.
      </p>
      <div className="flex flex-wrap justify-center gap-3">
        <button type="button" onClick={() => retry()}
          className="press inline-flex h-11 items-center gap-2 rounded-control bg-primary px-5 text-sm font-medium text-primary-fg">
          <RotateCcw className="h-4 w-4" aria-hidden />
          Réessayer
        </button>
        <a href="/accueil" className="press inline-flex h-11 items-center gap-2 rounded-control border border-line bg-raised px-5 text-sm font-medium">
          <House className="h-4 w-4" aria-hidden />
          Retour à l’accueil
        </a>
      </div>
    </div>
  );
}
