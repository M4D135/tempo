'use client';

// Réglages de célébration : emoji et couleur des anniversaires, activation
// de la carte du jour J et de l'alerte collègues, décorations saisonnières.
// Tout est borné côté serveur (validation + permission user.manage).

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Alert, Card, cn } from '@/components/ui';
import type { CelebrationSettings } from '@/server/services/celebrations';
import { setCelebrationSettingsAction } from './celebrations-actions';

const EMOJI_PRESETS = ['🎂', '🎉', '🥳', '🎈', '🧁', '🎁', '✨', '🎊'];

const inputClass = 'h-10 w-full rounded-control border border-line bg-raised px-3 text-sm text-fg';

function SwitchRow({
  label,
  description,
  checked,
  disabled,
  onToggle,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: (next: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4 rounded-control border border-line bg-sunken/30 p-3.5">
      <div className="min-w-0">
        <p className="text-sm font-medium">{label}</p>
        <p className="mt-0.5 text-xs leading-relaxed text-muted">{description}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onToggle(!checked)}
        className={cn(
          'relative h-6 w-11 shrink-0 rounded-full transition-colors',
          checked ? 'bg-primary' : 'bg-line',
          disabled && 'opacity-50 pointer-events-none',
        )}
      >
        <span
          className={cn(
            'absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all',
            checked ? 'left-[1.375rem]' : 'left-0.5',
          )}
        />
      </button>
    </div>
  );
}

export function CelebrationsEditor({
  settings,
}: {
  settings: CelebrationSettings;
}) {
  const router = useRouter();
  const [draft, setDraft] = useState<CelebrationSettings>(settings);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const save = (partial: Partial<CelebrationSettings>) => {
    const next = { ...draft, ...partial };
    setDraft(next);
    start(async () => {
      const result = await setCelebrationSettingsAction(next);
      if (result.ok) {
        setError(null);
        router.refresh();
      } else {
        setError(result.error ?? 'Modification impossible.');
      }
    });
  };

  return (
    <Card className="space-y-4 p-5">
      {error && <Alert level="danger">{error}</Alert>}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <span className="block text-sm font-medium">Emoji d’anniversaire</span>
          <div className="flex flex-wrap items-center gap-1.5">
            {EMOJI_PRESETS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                disabled={pending}
                onClick={() => save({ birthdayEmoji: emoji })}
                aria-label={`Emoji ${emoji}`}
                className={cn(
                  'press h-10 w-10 rounded-control border text-xl inline-flex items-center justify-center',
                  draft.birthdayEmoji === emoji
                    ? 'border-primary bg-primary-soft'
                    : 'border-line bg-raised hover:border-primary/40',
                )}
              >
                {emoji}
              </button>
            ))}
            <input
              type="text"
              maxLength={8}
              value={draft.birthdayEmoji}
              disabled={pending}
              onChange={(event) => save({ birthdayEmoji: event.target.value || '🎂' })}
              aria-label="Emoji personnalisé"
              className={cn(inputClass, 'w-20 text-center text-xl')}
            />
          </div>
          <p className="text-xs text-muted">Affiché sur la carte du jour J et l’alerte collègues.</p>
        </div>
        <div className="space-y-1.5">
          <span className="block text-sm font-medium">Couleur d’accent</span>
          <span className="flex h-10 items-center gap-2 rounded-control border border-line bg-raised px-2">
            <input
              type="color"
              aria-label="Couleur d’accent des anniversaires"
              value={draft.birthdayColor ?? '#f59e0b'}
              disabled={pending}
              onChange={(event) => save({ birthdayColor: event.target.value })}
              className="h-7 w-9 cursor-pointer rounded border-0 bg-transparent p-0"
            />
            <span className="text-xs text-muted">
              {draft.birthdayColor ?? 'Teinte solaire du thème (défaut)'}
            </span>
            <button
              type="button"
              disabled={pending}
              onClick={() => save({ birthdayColor: null })}
              className="press ml-auto text-xs font-medium text-muted hover:text-fg"
            >
              Défaut
            </button>
          </span>
          <p className="text-xs text-muted">Bordures et fonds des deux éléments d’anniversaire.</p>
        </div>
      </div>

      <SwitchRow
        label="Carte du jour J"
        description="La personne concernée voit une carte décorée le jour de son anniversaire."
        checked={draft.birthdaySelfCard}
        disabled={pending}
        onToggle={(next) => save({ birthdaySelfCard: next })}
      />
      <SwitchRow
        label="Alerte collègues"
        description="« Pensez à leur souhaiter » pour les anniversaires rendus visibles du périmètre — prénoms uniquement, jamais l’âge."
        checked={draft.birthdayTeamAlert}
        disabled={pending}
        onToggle={(next) => save({ birthdayTeamAlert: next })}
      />
      <SwitchRow
        label="Décorations saisonnières"
        description="Halo coloré statique et cadré en haut de l’accueil (Noël, Pâques, saisons…), sans pictogramme derrière les contenus."
        checked={draft.seasonsEnabled}
        disabled={pending}
        onToggle={(next) => save({ seasonsEnabled: next })}
      />
      {draft.seasonsEnabled && (
        <div className="flex items-center justify-between gap-4 rounded-control border border-line bg-sunken/30 p-3.5">
          <div className="min-w-0">
            <p className="text-sm font-medium">Intensité du décor</p>
            <p className="mt-0.5 text-xs text-muted">Discrète atténue encore les halos et les lignes d’accent.</p>
          </div>
          <div className="inline-flex rounded-control border border-line overflow-hidden">
            {(['normal', 'subtle'] as const).map((density) => (
              <button
                key={density}
                type="button"
                disabled={pending}
                onClick={() => save({ seasonDensity: density })}
                aria-pressed={draft.seasonDensity === density}
                className={cn(
                  'h-9 px-3.5 text-xs font-medium',
                  draft.seasonDensity === density
                    ? 'bg-primary-soft text-primary-ink'
                    : 'bg-raised text-muted hover:bg-sunken/60',
                )}
              >
                {density === 'normal' ? 'Normale' : 'Discrète'}
              </button>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
