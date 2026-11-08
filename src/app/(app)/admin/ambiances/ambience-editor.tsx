'use client';

// Éditeur des moments d’ambiance : activer ou couper chaque moment et choisir
// sa couleur d’accent, avec prévisualisation du halo statique en direct. La
// sauvegarde écrit settings.celebrations.ambiance (gardée par
// « user.manage » côté service) — un moment coupé retombe sur la saison du
// jour, une saison coupée éteint l’ambiance.

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { RotateCcw, Save } from 'lucide-react';
import { Alert, Button, Card, cn } from '@/components/ui';
import { AmbienceBadge, AmbienceLayer } from '@/components/joy/ambience-layer';
import {
  customizeMoment,
  type AmbienceMoment,
  type AmbienceOverride,
} from '@/lib/ambience';
import { saveAmbianceOverridesAction } from './celebrations-actions';

const KIND_LABELS: Record<string, string> = {
  'holiday-festive': 'Jour férié',
  'holiday-solemn': 'Férié — sobre',
  'special-day': 'Jour spécial',
  'school-holiday': 'Vacances scolaires',
  'season': 'Saison',
};

interface Draft {
  enabled: boolean;
  /** Conservé pour compatibilité avec les anciens réglages, jamais rendu. */
  legacyGlyphs?: string[];
  accentEnabled: boolean;
  accent: string;
}

const HEX_RE = /^#[\da-f]{6}$/i;

function draftOverride(draft: Draft): AmbienceOverride {
  return {
    enabled: draft.enabled,
    ...(draft.legacyGlyphs && draft.legacyGlyphs.length > 0 ? { glyphs: draft.legacyGlyphs } : {}),
    ...(draft.accentEnabled && HEX_RE.test(draft.accent) ? { accent: draft.accent.toLowerCase() } : {}),
  };
}

export function AmbienceEditor({
  moments,
  initial,
  density,
}: {
  moments: readonly AmbienceMoment[];
  initial: Record<string, AmbienceOverride>;
  density: 'normal' | 'subtle';
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() => {
    const result: Record<string, Draft> = {};
    for (const moment of moments) {
      const override = initial[moment.id];
      result[moment.id] = {
        enabled: override?.enabled !== false,
        legacyGlyphs: override?.glyphs,
        accentEnabled: override?.accent != null,
        accent: override?.accent ?? '#d9a13c',
      };
    }
    return result;
  });

  const patch = (id: string, partial: Partial<Draft>) =>
    setDrafts((current) => ({ ...current, [id]: { ...current[id], ...partial } }));

  const save = () => {
    startTransition(async () => {
      setFeedback(null);
      const overrides: Record<string, AmbienceOverride> = {};
      for (const moment of moments) {
        const draft = drafts[moment.id];
        const override = draftOverride(draft);
        const isDefault = override.enabled
          && (override.glyphs?.length ?? 0) === 0
          && !override.accent;
        if (isDefault) continue; // rien à persister pour ce moment
        overrides[moment.id] = override;
      }
      const response = await saveAmbianceOverridesAction(overrides);
      if (response.ok) {
        setFeedback({ ok: true, text: response.message ?? 'Ambiances enregistrées.' });
        router.refresh();
      } else {
        setFeedback({ ok: false, text: response.error ?? 'Enregistrement impossible.' });
      }
    });
  };

  return (
    <Card className="space-y-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">Moments d’ambiance</h2>
          <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted">
            L’accueil et le liseré de la barre du haut suivent le moment de l’année :
            coupez ceux qui ne vous conviennent pas (retombée sur la saison du jour),
            puis ajustez éventuellement leur couleur. Le décor reste statique,
            limité au haut de page et ne traverse jamais les contenus.
          </p>
        </div>
        <Button type="button" loading={pending} onClick={save}>
          <Save className="h-4 w-4" aria-hidden />
          Enregistrer les ambiances
        </Button>
      </div>
      {feedback && (
        <Alert level={feedback.ok ? 'success' : 'danger'}>{feedback.text}</Alert>
      )}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {moments.map((moment) => {
          const draft = drafts[moment.id];
          const preview = customizeMoment(moment, draftOverride(draft));
          return (
            <div key={moment.id} className="overflow-hidden rounded-card border border-line bg-raised/40">
              <div
                className={cn(
                  'relative isolate h-32 border-b border-line bg-bg transition-opacity',
                  !draft.enabled && 'opacity-40',
                )}
              >
                <div
                  aria-hidden
                  className="amb-hairline"
                  style={{ background: preview.palette.hairline, top: 0, bottom: 'auto' }}
                />
                <AmbienceLayer moment={preview} density={density} surface="preview" />
                <div className="absolute inset-x-0 bottom-0 z-10 flex items-end justify-between gap-2 bg-gradient-to-t from-bg/85 to-transparent p-2.5">
                  <div className="min-w-0">
                    <AmbienceBadge moment={preview} />
                    <p className="text-[0.65rem] text-muted">
                      {KIND_LABELS[moment.kind] ?? moment.kind}
                    </p>
                  </div>
                  <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[0.7rem] font-medium text-muted">
                    <input
                      type="checkbox"
                      checked={draft.enabled}
                      onChange={(event) => patch(moment.id, { enabled: event.target.checked })}
                      className="h-3.5 w-3.5 accent-[var(--primary)]"
                    />
                    Actif
                  </label>
                </div>
              </div>
              <div className="space-y-2 p-3">
                <div className="flex items-center gap-2">
                  <label className="flex cursor-pointer items-center gap-1.5 text-[0.7rem] text-muted">
                    <input
                      type="checkbox"
                      checked={draft.accentEnabled}
                      onChange={(event) => patch(moment.id, { accentEnabled: event.target.checked })}
                      className="h-3.5 w-3.5 accent-[var(--primary)]"
                    />
                    Couleur
                  </label>
                  {draft.accentEnabled && (
                    <input
                      type="color"
                      value={draft.accent}
                      onChange={(event) => patch(moment.id, { accent: event.target.value })}
                      aria-label={`Couleur d’accent de ${moment.label}`}
                      className="h-8 w-12 cursor-pointer rounded-control border border-line bg-bg"
                    />
                  )}
                  <span className="flex-1" />
                  <button
                    type="button"
                    onClick={() => patch(moment.id, {
                      enabled: true,
                      legacyGlyphs: undefined,
                      accentEnabled: false,
                    })}
                    className="press inline-flex items-center gap-1 text-[0.7rem] text-muted hover:text-fg"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                    Défaut
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
