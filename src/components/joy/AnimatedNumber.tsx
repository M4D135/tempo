'use client';

// Compteur qui s'anime de 0 à `value` (~800ms, easeOutCubic) via manipulation
// directe du DOM (pas de setState → pas de cascading renders). Respecte
// prefers-reduced-motion : snap direct sans animation. Le rendu serveur et la
// dernière image portent la valeur exacte, au format décimal français
// (24,5 et non 25) : un solde au demi-jour ne doit jamais être arrondi.

import { useEffect, useRef } from 'react';

const FORMAT = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 2 });
export const formatAnimatedNumber = (value: number) => FORMAT.format(value);

/** Texte d'une image de l'animation : demi-unités pendant la course, valeur exacte à la fin. */
export function animatedNumberFrame(value: number, progress: number): string {
  if (progress >= 1) return formatAnimatedNumber(value);
  const eased = 1 - Math.pow(1 - Math.max(0, progress), 3);
  return formatAnimatedNumber(Math.round(eased * value * 2) / 2);
}

export function AnimatedNumber({
  value,
  duration = 800,
  className,
}: {
  value: number;
  duration?: number;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const reduce =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce || value === 0) {
      el.textContent = formatAnimatedNumber(value);
      return;
    }
    let raf = 0;
    let start: number | null = null;
    const step = (ts: number) => {
      if (start === null) start = ts;
      const p = Math.min((ts - start) / duration, 1);
      el.textContent = animatedNumberFrame(value, p);
      if (p < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value, duration]);

  return <span ref={ref} className={className} data-animated-number="">{formatAnimatedNumber(value)}</span>;
}
