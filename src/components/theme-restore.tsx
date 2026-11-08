'use client';

// Relecture croisée de la vague 3 : une page qui appelle notFound() hors de
// toute frontière de chargement (pages publiques des textes non publiés)
// reçoit de Next un document de secours que le navigateur rend en entier ; le
// script de thème du layout racine n'y est pas exécuté et la classe `dark`
// disparaît. Même règle que ce script (src/app/layout.tsx) : préférence
// mémorisée, sinon le sombre par défaut.

import { useLayoutEffect } from 'react';

export function ThemeRestore() {
  useLayoutEffect(() => {
    try {
      const stored = localStorage.getItem('tempo-theme');
      document.documentElement.classList.toggle('dark', stored ? stored === 'dark' : true);
    } catch {
      // Stockage indisponible : thème laissé tel quel, comme le script initial.
    }
  }, []);
  return null;
}
