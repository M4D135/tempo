// Navigation de période du calendrier (précédent / suivant / aujourd'hui).
// Les liens Next restent utilisables même avant l'hydratation et laissent le
// routeur App gérer lui-même sa transition. Cela évite d'imbriquer une seconde
// transition React, qui pouvait rester en attente lors d'un changement de mois.

import { ChevronLeft, ChevronRight } from 'lucide-react';
import Link from 'next/link';

export function CalendarPeriodNav({
  previousHref,
  nextHref,
  todayHref,
  label,
  previousLabel,
  nextLabel,
}: {
  previousHref: string;
  nextHref: string;
  todayHref: string;
  label: string;
  previousLabel: string;
  nextLabel: string;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <div className="inline-flex min-w-0 flex-1 items-center rounded-control border border-line bg-raised sm:flex-none">
        <Link
          href={previousHref}
          aria-label={previousLabel}
          className="press h-9 w-9 shrink-0 inline-flex items-center justify-center text-muted hover:text-fg"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />
        </Link>
        <span aria-label="Période affichée" className="min-w-0 flex-1 whitespace-nowrap px-1 text-center text-xs font-medium first-letter:uppercase sm:min-w-36 sm:px-2 sm:text-sm">
          {label}
        </span>
        <Link
          href={nextHref}
          aria-label={nextLabel}
          className="press h-9 w-9 shrink-0 inline-flex items-center justify-center text-muted hover:text-fg"
        >
          <ChevronRight className="h-4 w-4" aria-hidden />
        </Link>
      </div>
      <Link
        href={todayHref}
        className="h-9 shrink-0 px-3 rounded-control border border-line bg-raised text-sm font-medium inline-flex items-center text-muted hover:text-fg"
      >
        <span className="sm:hidden">Auj.</span>
        <span className="hidden sm:inline">Aujourd’hui</span>
      </Link>
    </div>
  );
}
