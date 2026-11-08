'use client';

// Bouton « Imprimer / PDF » réutilisable : ouvre la boîte d'impression du
// navigateur (l'utilisateur y choisit « Enregistrer en PDF » si besoin).
// Le CSS print global masque la coquille app (voir globals.css).

import { Printer } from 'lucide-react';
import { cn } from '@/components/ui';

export function PrintPageButton({ label = 'Imprimer / PDF' }: { label?: string }) {
  return (
    <button
      type="button"
      onClick={() => window.print()}
      title="Imprimer cette page ou l’enregistrer en PDF"
      aria-label="Imprimer ou exporter en PDF"
      className={cn(
        'press inline-flex h-9 items-center justify-center gap-2 rounded-control border border-line bg-raised px-3 text-sm font-medium text-muted hover:text-fg',
      )}
    >
      <Printer className="h-4 w-4" aria-hidden />
      <span className="hidden sm:inline">{label}</span>
    </button>
  );
}