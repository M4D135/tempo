'use client';

// Flou de transition : un calque floute le contenu situé derrière l'indicateur
// PENDANT le chargement et disparaît EXACTEMENT quand le load est terminé.
// Aucun délai fixe, aucun timer — le flou suit les signaux réels de fin.
//
// Signal exact, zéro tempo : `data-app-loading` sur <html>, posé par le
// loading.tsx de la route puis retiré quand Next commit l'arbre RSC prêt.

import { useSyncExternalStore } from 'react';
import { cn } from '@/components/ui';

function subscribeLoading(callback: () => void) {
  const observer = new MutationObserver(callback);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-app-loading'],
  });
  return () => observer.disconnect();
}

function getLoadingSnapshot(): boolean {
  return document.documentElement.hasAttribute('data-app-loading');
}

export function NavigationBlur({ sidebarCollapsed }: { sidebarCollapsed: boolean }) {
  const routeLoading = useSyncExternalStore(
    subscribeLoading,
    getLoadingSnapshot,
    () => false,
  );
  return (
    <>
      {routeLoading && (
        <div
          role="status"
          aria-live="polite"
          aria-label="Chargement de la page"
          className={cn(
            'pointer-events-auto fixed inset-x-0 top-14 bottom-0 z-30 flex items-center justify-center bg-bg/20 backdrop-blur-[4px]',
            sidebarCollapsed ? 'lg:left-16' : 'lg:left-60',
          )}
        >
          <div className="flex items-center gap-2.5 rounded-full bg-raised/90 px-4 py-2 shadow-lg ring-1 ring-line/40">
            <div aria-hidden className="h-4 w-4 animate-spin rounded-full border-2 border-primary/30 border-t-primary" />
            <span aria-hidden className="text-xs font-medium text-muted">Chargement…</span>
          </div>
        </div>
      )}
    </>
  );
}
