'use client';

// Plein écran global : embarqué dans la barre supérieure de l'application.
// Sur le calendrier, la surface dédiée (#calendrier-surface) prend l'écran
// et masque la coquille (menu, barre) ; partout ailleurs, la page entière.

import { useEffect, useRef, useState } from 'react';
import { Expand, Shrink } from 'lucide-react';

export function FullscreenToggle({ className = '' }: { className?: string }) {
  const [active, setActive] = useState(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    const onChange = () => setActive(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onChange);
    return () => {
      mounted.current = false;
      document.removeEventListener('fullscreenchange', onChange);
    };
  }, []);

  const toggle = async () => {
    try {
      if (!mounted.current) return;
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        return;
      }
      const target = document.getElementById('calendrier-surface') ?? document.documentElement;
      await target.requestFullscreen();
    } catch {
      // Plein écran refusé (politique navigateur) : l'interface reste intacte.
    }
  };

  return (
    <button
      type="button"
      onClick={() => void toggle()}
      title={active ? 'Quitter le plein écran' : 'Plein écran'}
      aria-label={active ? 'Quitter le plein écran' : 'Plein écran'}
      aria-pressed={active}
      className={`press h-9 w-9 rounded-control inline-flex items-center justify-center hover:bg-sunken ${
        active ? 'text-primary-ink' : 'text-muted hover:text-fg'
      } ${className}`}
    >
      {active ? <Shrink className="h-4.5 w-4.5" aria-hidden /> : <Expand className="h-4.5 w-4.5" aria-hidden />}
    </button>
  );
}