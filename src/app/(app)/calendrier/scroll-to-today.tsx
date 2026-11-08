'use client';

import { useEffect } from 'react';
import { LocateFixed } from 'lucide-react';

/** Fait défiler horizontalement un tableau large pour amener la colonne du jour à l'écran. */
function scrollToTodayColumn(containerId: string) {
  const container = document.getElementById(containerId);
  const target = container?.querySelector<HTMLElement>('[data-today-column]');
  if (!container || !target) return false;
  const sticky = container.querySelector<HTMLElement>('[data-sticky-column]')?.getBoundingClientRect().width ?? 0;
  const offset = target.getBoundingClientRect().left - container.getBoundingClientRect().left + container.scrollLeft;
  // Quelques jours de contexte restent visibles avant aujourd'hui.
  const context = Math.min(container.clientWidth / 4, target.getBoundingClientRect().width * 6);
  container.scrollLeft = Math.max(0, offset - sticky - context);
  return true;
}

/** Amène la journée courante au centre d'une liste verticale longue. */
function scrollToTodayRow(containerId: string) {
  const target = document.getElementById(containerId)?.querySelector<HTMLElement>('[data-today]');
  if (!target) return false;
  target.scrollIntoView({ block: 'center' });
  return true;
}

/**
 * Positionne automatiquement les vues longues sur aujourd'hui (défilement
 * initial) et propose de revenir au jour courant.
 */
export function ScrollToToday({
  containerId,
  windowKey,
  axis = 'horizontal',
}: {
  containerId: string;
  windowKey: string;
  axis?: 'horizontal' | 'vertical';
}) {
  useEffect(() => {
    if (axis === 'vertical') scrollToTodayRow(containerId);
    else scrollToTodayColumn(containerId);
  }, [axis, containerId, windowKey]);

  return (
    <button
      type="button"
      onClick={() => {
        const container = document.getElementById(containerId);
        const found = axis === 'vertical' ? scrollToTodayRow(containerId) : scrollToTodayColumn(containerId);
        if (found) container?.querySelector<HTMLElement>('[data-today] a, [data-today], [data-today-column] a, [data-today-column]')?.focus({ preventScroll: true });
      }}
      className="press inline-flex min-h-8 items-center gap-1.5 rounded-control border border-line bg-raised px-2.5 text-xs font-medium text-muted hover:text-fg print:hidden"
    >
      <LocateFixed className="h-3.5 w-3.5" aria-hidden />
      Aller à aujourd’hui
    </button>
  );
}
