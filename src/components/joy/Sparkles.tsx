'use client';

// Pastille joyeuse pour signaler un congé imminent.
// Effet shimmer doré subtil (2s), respecte prefers-reduced-motion (statique).

import { Sparkles as SparklesIcon } from 'lucide-react';
import { cn } from '@/components/ui';

export function Sparkles({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <span className={cn('joy-sparkle inline-flex items-center gap-1.5', className)}>
      <SparklesIcon className="h-4 w-4 joy-sparkle-icon" aria-hidden />
      <span className="joy-sparkle-text">{children}</span>
    </span>
  );
}
