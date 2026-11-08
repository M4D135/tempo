'use client';

// Mini-effet confetti : 6 carrés colorés qui tombent (~750ms) puis disparaissent.
// Se déclenche au mount si `celebrate` est true. Implémentation par manipulation
// directe du DOM (pas de setState → conforme aux règles de pureté React, et
// aucun re-render). prefers-reduced-motion est géré globalement par globals.css.

import { useEffect, useRef } from 'react';
import { cn } from '@/components/ui';

const COLORS = ['#5457d6', '#d7402f', '#157a4a', '#e5b04a', '#1f66ad', '#9a6200'];

export function Confetti({
  celebrate,
  className,
}: {
  celebrate: boolean;
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!celebrate) return;
    const container = containerRef.current;
    if (!container) return;

    // Génère 6 pièces avec positions aléatoires (hors rendu).
    const pieces: HTMLSpanElement[] = [];
    for (let i = 0; i < 6; i++) {
      const el = document.createElement('span');
      el.className = 'joy-confetti-piece absolute top-0';
      el.style.left = `${10 + Math.random() * 80}%`;
      el.style.backgroundColor = COLORS[i % COLORS.length];
      el.style.animationDelay = `${Math.random() * 0.15}s`;
      el.style.setProperty('--joy-drift', `${(Math.random() - 0.5) * 40}px`);
      container.appendChild(el);
      pieces.push(el);
    }

    const t = setTimeout(() => {
      for (const p of pieces) p.remove();
    }, 900);
    return () => {
      clearTimeout(t);
      for (const p of pieces) p.remove();
    };
  }, [celebrate]);

  if (!celebrate) return null;

  return (
    <div
      ref={containerRef}
      className={cn('pointer-events-none absolute inset-0 overflow-hidden', className)}
      aria-hidden
    />
  );
}
