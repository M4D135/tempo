'use client';

import Image, { type StaticImageData } from 'next/image';
import { useSyncExternalStore } from 'react';

function subscribe(change: () => void) {
  const observer = new MutationObserver(change);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  return () => observer.disconnect();
}
const snapshot = () => document.documentElement.classList.contains('dark') ? 'dark' : 'light';
const serverSnapshot = () => null;

/** Le script de thème a déjà appliqué la préférence locale avant hydratation.
 * Une seule source est montée ; la place est réservée même avant son chargement. */
export function ThemedScreenshot({ light, dark, alt, hero }: {
  light: StaticImageData; dark: StaticImageData; alt: string; hero: boolean;
}) {
  const theme = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  return <div className="relative w-full bg-sunken" style={{ aspectRatio: `${light.width} / ${light.height}` }}>
    {theme && <Image src={theme === 'dark' ? dark : light} alt={alt} fill className="object-contain"
      sizes={hero ? '(min-width: 1440px) 1280px, 100vw' : '(min-width: 1024px) 760px, 100vw'}
      placeholder="blur" loading={hero ? 'eager' : 'lazy'} />}
    <noscript>
      {/* Sans JavaScript, aucun choix local n'est disponible et aucune hydratation ne chargera la capture. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={light.src} width={light.width} height={light.height} alt={alt} className="h-auto w-full" loading={hero ? 'eager' : 'lazy'} />
    </noscript>
  </div>;
}
