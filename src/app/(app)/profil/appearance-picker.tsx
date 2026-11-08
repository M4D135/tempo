'use client';

// Apparence personnelle : thème de couleur (12 paires clair/sombre) et
// police d'interface. Le choix persiste en cookie serveur — appliqué dès
// le premier rendu suivant, sans flash, et immédiatement en local.

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Card, cn } from '@/components/ui';
import { COLOR_THEMES } from '@/lib/themes';
import { UI_FONTS } from '@/lib/fonts';
import { savePref } from '@/lib/save-pref';

export function AppearancePicker({
  initialTheme,
  initialFont,
}: {
  initialTheme: string;
  initialFont: string;
}) {
  const router = useRouter();
  const [theme, setTheme] = useState(initialTheme);
  const [font, setFont] = useState(initialFont);
  const [, start] = useTransition();

  const applyTheme = (id: string) => {
    setTheme(id);
    document.documentElement.setAttribute('data-theme', id);
    start(async () => {
      await savePref('theme', id);
      router.refresh();
    });
  };

  const applyFont = (id: string) => {
    setFont(id);
    document.documentElement.setAttribute('data-font', id);
    start(async () => {
      await savePref('police', id);
      router.refresh();
    });
  };

  return (
    <div className="space-y-5">
      <section aria-label="Thème de couleur" className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold">Couleurs</h3>
          <p className="mt-0.5 text-xs text-muted">
            {COLOR_THEMES.length} ambiances, chacune en clair et en sombre — le bouton lune/soleil
            de la barre supérieure bascule entre les deux (sombre par défaut).
          </p>
        </div>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4">
          {COLOR_THEMES.map((candidate) => {
            const active = candidate.id === theme;
            return (
              <button
                key={candidate.id}
                type="button"
                onClick={() => applyTheme(candidate.id)}
                aria-pressed={active}
                className={cn(
                  'press group relative overflow-hidden rounded-card border p-3 text-left transition-all duration-200',
                  active
                    ? 'border-primary/60 shadow-pop'
                    : 'border-line bg-raised hover:-translate-y-0.5 hover:shadow-card',
                )}
              >
                <span className="flex items-center gap-2">
                  <span className="flex h-7 w-12 overflow-hidden rounded-full border border-line" aria-hidden>
                    <span className="h-full w-1/2" style={{ backgroundColor: candidate.light }} />
                    <span className="h-full w-1/2" style={{ backgroundColor: candidate.dark }} />
                  </span>
                  <span className="text-sm font-medium">{candidate.label}</span>
                </span>
                <span className="mt-2 flex gap-1" aria-hidden>
                  {[candidate.light, candidate.dark, candidate.light].map((color, index) => (
                    <span key={index} className="h-1.5 flex-1 rounded-full" style={{ backgroundColor: color, opacity: 0.35 }} />
                  ))}
                </span>
                {active && (
                  <span className="absolute right-2 top-2 inline-flex h-5 items-center rounded-full bg-primary px-1.5 text-[0.6rem] font-bold text-primary-fg">
                    Actif
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </section>

      <section aria-label="Police d'interface" className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold">Police</h3>
          <p className="mt-0.5 text-xs text-muted">
            Le texte de toute l’interface ; le bandeau LED garde toujours sa police d’affichage.
          </p>
        </div>
        <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
          {UI_FONTS.map((candidate) => {
            const active = candidate.id === font;
            const previewClass = {
              geiste: 'font-sans',
              ronde: 'font-sans [font-family:var(--font-nunito)]',
              serif: 'font-serif [font-family:var(--font-serif-ui)]',
              mono: 'font-mono',
              sora: 'font-sans [font-family:var(--font-sora)]',
              grotesque: 'font-sans [font-family:var(--font-space-grotesk)]',
              lora: 'font-serif [font-family:var(--font-lora)]',
              jetbrains: 'font-mono [font-family:var(--font-jetbrains-mono)]',
            }[candidate.id] ?? 'font-sans';
            return (
              <button
                key={candidate.id}
                type="button"
                onClick={() => applyFont(candidate.id)}
                aria-pressed={active}
                className={cn(
                  'press rounded-card border p-3.5 text-left transition-all duration-200',
                  active
                    ? 'border-primary/60 bg-primary-soft/40 shadow-card'
                    : 'border-line bg-raised hover:-translate-y-0.5 hover:shadow-card',
                )}
              >
                <span className={cn('block text-lg font-semibold leading-tight', previewClass)}>
                  Aa
                </span>
                <span className="mt-1.5 block text-sm font-medium">{candidate.label}</span>
                <span className="block text-xs text-muted">{candidate.description}</span>
              </button>
            );
          })}
        </div>
      </section>

      <Card className="p-4">
        <p className="text-xs leading-relaxed text-muted">
          Vos choix sont mémorisés sur ce navigateur.
          La charte reste respectée partout : seuls l’identité colorée et le
          dessin des lettres changent — jamais la sémantique (vert = succès,
          ambre = attention, corail = absent).
        </p>
      </Card>
    </div>
  );
}
