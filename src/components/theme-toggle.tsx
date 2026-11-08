'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { Moon, Sun } from 'lucide-react';

// Observe la classe `dark` sur <html> — source de vérité unique du thème
// (modifiable aussi par la palette de commandes).
function subscribe(callback: () => void) {
  const observer = new MutationObserver(callback);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  return () => observer.disconnect();
}

export function ThemeToggle({ className = '' }: { className?: string }) {
  const dark = useSyncExternalStore(
    subscribe,
    () => document.documentElement.classList.contains('dark'),
    () => false,
  );

  const toggle = useCallback(() => {
    const next = !document.documentElement.classList.contains('dark');
    document.documentElement.classList.toggle('dark', next);
    try {
      localStorage.setItem('tempo-theme', next ? 'dark' : 'light');
    } catch {}
  }, []);

  return (
    <button
      type="button"
      onClick={toggle}
      className={`press h-9 w-9 rounded-control inline-flex items-center justify-center text-muted hover:bg-sunken hover:text-fg ${className}`}
      aria-label={dark ? 'Passer en mode clair' : 'Passer en mode sombre'}
      title={dark ? 'Mode clair' : 'Mode sombre'}
    >
      {dark ? <Sun className="h-4.5 w-4.5" aria-hidden /> : <Moon className="h-4.5 w-4.5" aria-hidden />}
    </button>
  );
}
