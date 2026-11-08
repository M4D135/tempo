'use client';

// Signal de navigation : pose un attribut sur <html> pendant que l'état de
// chargement d'une route est affiché, et le retire à la fin. La barre du haut
// réagit en CSS pur (voir .top-progress dans globals.css) — aucun état React,
// aucun rendu supplémentaire.

import { useEffect } from 'react';

export function NavigationSignal() {
  useEffect(() => {
    document.documentElement.setAttribute('data-app-loading', '');
    return () => {
      document.documentElement.removeAttribute('data-app-loading');
    };
  }, []);
  return null;
}
