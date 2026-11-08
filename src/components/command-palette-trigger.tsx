'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import type { ShellCapabilities } from './app-shell';

const Palette = dynamic(() => import('./command-palette').then((module) => module.CommandPalette), {
  ssr: false,
  loading: () => <div role="status" className="fixed inset-x-4 top-24 z-50 mx-auto max-w-lg rounded-panel border border-line bg-raised p-4 shadow-pop">Ouverture de la recherche…</div>,
});

export function CommandPaletteTrigger({ capabilities }: { capabilities: ShellCapabilities & { canValidate: boolean } }) {
  const [open, setOpen] = useState(false);
  const previousFocus = useRef<HTMLElement | null>(null);
  const close = useCallback(() => {
    setOpen(false);
    if (previousFocus.current?.isConnected) previousFocus.current.focus();
  }, []);
  useEffect(() => {
    const show = (event?: Event) => {
      if (open) return;
      // Safari ne donne pas forcément le focus au bouton cliqué. Conserver
      // le déclencheur explicite, sinon l’élément actif du raccourci clavier.
      const trigger = event instanceof CustomEvent ? event.detail : document.activeElement;
      previousFocus.current = trigger instanceof HTMLElement ? trigger : null;
      setOpen(true);
    };
    const key = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault(); if (open) close(); else show();
      } else if (open && event.key === 'Escape') { event.preventDefault(); close(); }
    };
    window.addEventListener('keydown', key);
    window.addEventListener('tempo:command-palette', show);
    return () => { window.removeEventListener('keydown', key); window.removeEventListener('tempo:command-palette', show); };
  }, [open, close]);
  return open ? <Palette capabilities={capabilities} onClose={close} /> : null;
}
