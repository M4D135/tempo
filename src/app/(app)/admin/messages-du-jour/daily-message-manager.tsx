'use client';

import { FormEvent, useMemo, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  Layers,
  BookOpenText, Check, Globe2, Pencil, Plus, RadioTower, Save, Search,
  Shuffle, Trash2, X, Power, PowerOff,
} from 'lucide-react';
import { Alert, Button, Card, Pill, cn } from '@/components/ui';
import {
  createDailyMessageAction,
  deleteDailyMessageAction,
  saveDailyMessageConfigAction,
  applyDailyMessageConfigToAllTeamsAction,
  saveSharedDailyMessageConfigAction,
  setDailyMessagesEnabledAction,
  updateDailyMessageAction,
  type DailyMessageActionResult,
} from './actions';

type MessageMode = 'DAILY_RANDOM' | 'MANUAL';

export interface EditableDailyMessage {
  id: string;
  teamId: string | null;
  text: string;
  origin: string | null;
  culture: string | null;
  country: string | null;
  theme: string;
  tone: string;
  active: boolean;
  author: string | null;
  source: string | null;
  updatedAt: string;
  team: { name: string } | null;
  editable: boolean;
}

export interface EditableDailyMessageTeam {
  id: string;
  name: string;
  color: string;
  dailyMessageConfig: {
    enabled: boolean;
    label: string | null;
    mode: MessageMode;
    filterThemes: string[];
    filterTones: string[];
    filterOrigins: string[];
    filterCultures: string[];
    filterCountries: string[];
    manualMessageId: string | null;
    appearanceBgColor?: string | null;
    appearanceTextColor?: string | null;
    appearanceFontFamily?: 'SYSTEM' | 'SERIF' | 'MONO' | 'ROUNDED';
    appearanceFontScale?: number;
    appearanceHeight?: 'COMPACT' | 'NORMAL' | 'LARGE';
  } | null;
}

export type EditableSharedBannerConfig = {
  enabled: boolean;
  label: string | null;
  mode: 'DAILY_RANDOM' | 'MANUAL';
  filterThemes: string[];
  filterTones: string[];
  filterOrigins: string[];
  filterCultures: string[];
  filterCountries: string[];
  manualMessageId: string | null;
  appearanceBgColor?: string | null;
  appearanceTextColor?: string | null;
  appearanceFontFamily?: 'SYSTEM' | 'SERIF' | 'MONO' | 'ROUNDED';
  appearanceFontScale?: number;
  appearanceHeight?: 'COMPACT' | 'NORMAL' | 'LARGE';
} | null;

interface Props {
  manageAll: boolean;
  featureEnabled: boolean;
  teams: EditableDailyMessageTeam[];
  messages: EditableDailyMessage[];
  sharedConfig: EditableSharedBannerConfig;
}

interface MessageDraft {
  teamId: string | null;
  text: string;
  origin: string | null;
  culture: string | null;
  country: string | null;
  theme: string;
  tone: string;
  active: boolean;
  author: string | null;
  source: string | null;
}

const LED_PREVIEW_TEXT = 'Aperçu en direct du bandeau de l’équipe — réglez les couleurs, la police et la hauteur.';
const LED_PREVIEW_TEXT_SHARED = 'Aperçu en direct du bandeau partagé — celui de toutes les équipes.';

import { DailyMessageLed } from '@/app/(app)/accueil/daily-message-led';

const inputClass =
  'h-10 w-full rounded-control border border-line bg-raised px-3 text-sm text-fg outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/15 disabled:cursor-not-allowed disabled:opacity-60';
const ALL_TEAMS_VALUE = '__all_teams__';

function unique(values: Array<string | null>): string[] {
  return [...new Set(values.filter((value): value is string => !!value))]
    .sort((left, right) => left.localeCompare(right, 'fr'));
}

function normalize(value: string | null): string {
  return (value ?? '').trim().toLocaleLowerCase('fr-FR');
}

function Feedback({ result }: { result: DailyMessageActionResult | null }) {
  if (!result) return null;
  return (
    <div aria-live="polite">
      <Alert level={result.ok ? 'success' : 'danger'}>
        {result.ok ? result.message : result.error}
      </Alert>
    </div>
  );
}

function FeatureSwitch({
  enabled,
  canToggle,
}: {
  enabled: boolean;
  canToggle: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<DailyMessageActionResult | null>(null);

  const toggle = () => {
    startTransition(async () => {
      setResult(null);
      const response = await setDailyMessagesEnabledAction(!enabled);
      setResult(response);
      if (response.ok) router.refresh();
    });
  };

  return (
    <Card className="p-4 sm:p-5">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
        <span className={cn(
          'inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-control',
          enabled
            ? 'bg-success-soft text-success'
            : 'bg-sunken text-muted',
        )}>
          {enabled
            ? <Power className="h-5 w-5" aria-hidden />
            : <PowerOff className="h-5 w-5" aria-hidden />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-semibold">Module Message du jour</h2>
            <Pill tone={enabled ? 'success' : 'neutral'}>
              {enabled ? 'Activé' : 'Désactivé'}
            </Pill>
          </div>
          <p className="mt-1 text-sm text-muted">
            {enabled
              ? 'Les membres voient le bandeau configuré pour chacune de leurs équipes.'
              : 'Aucun bandeau ni emplacement réservé n’apparaît sur les dashboards. Le catalogue et les réglages restent conservés.'}
          </p>
          {!canToggle && (
            <p className="mt-1 text-xs text-faint">
              L’activation globale est réservée à l’administration.
            </p>
          )}
        </div>
        {canToggle && (
          <Button
            type="button"
            variant={enabled ? 'secondary' : 'primary'}
            loading={pending}
            onClick={toggle}
            className="shrink-0"
          >
            {enabled
              ? <PowerOff className="h-4 w-4" aria-hidden />
              : <Power className="h-4 w-4" aria-hidden />}
            {enabled ? 'Désactiver' : 'Activer'}
          </Button>
        )}
      </div>
      <div className="mt-3">
        <Feedback result={result} />
      </div>
    </Card>
  );
}

function FilterChips({
  label,
  values,
  selected,
  onChange,
}: {
  label: string;
  values: string[];
  selected: string[];
  onChange: (values: string[]) => void;
}) {
  if (values.length === 0) return null;
  return (
    <fieldset className="space-y-2">
      <legend className="text-xs font-semibold text-muted">{label}</legend>
      <div className="flex flex-wrap gap-1.5">
        {values.map((value) => {
          const active = selected.includes(value);
          return (
            <button
              key={value}
              type="button"
              aria-pressed={active}
              onClick={() => onChange(
                active
                  ? selected.filter((item) => item !== value)
                  : [...selected, value],
              )}
              className={cn(
                'press inline-flex min-h-8 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition',
                active
                  ? 'border-primary/30 bg-primary-soft text-primary-ink'
                  : 'border-line bg-raised text-muted hover:text-fg',
              )}
            >
              {active && <Check className="h-3 w-3" aria-hidden />}
              {value}
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

function TeamBannerConfig({
  team,
  sharedConfig = null,
  messages,
  manageAll = false,
}: {
  team: EditableDailyMessageTeam | null;
  sharedConfig?: EditableSharedBannerConfig;
  messages: EditableDailyMessage[];
  manageAll?: boolean;
}) {
  const shared = team === null;
  const router = useRouter();
  const configSource = shared ? sharedConfig : team?.dailyMessageConfig ?? null;
  const previewTeam = {
    id: team?.id ?? 'partage',
    name: team?.name ?? 'Toutes les équipes',
    color: team?.color ?? '#5B5BD6',
  };
  const initial = {
    ...(configSource ?? {
      enabled: true,
      label: null,
      mode: 'DAILY_RANDOM' as const,
      filterThemes: [],
      filterTones: [],
      filterOrigins: [],
      filterCultures: [],
      filterCountries: [],
      manualMessageId: null,
    }),
    appearanceBgColor: configSource?.appearanceBgColor ?? null,
    appearanceTextColor: configSource?.appearanceTextColor ?? null,
    appearanceFontFamily: configSource?.appearanceFontFamily ?? 'SYSTEM',
    appearanceFontScale: configSource?.appearanceFontScale ?? 100,
    appearanceHeight: configSource?.appearanceHeight ?? 'NORMAL',
  };
  const [draft, setDraft] = useState(initial);
  const [result, setResult] = useState<DailyMessageActionResult | null>(null);
  const [pending, startTransition] = useTransition();
  const [applyAllArmed, setApplyAllArmed] = useState(false);

  const applyAll = () => {
    if (!team) return;
    startTransition(async () => {
      setResult(null);
      const response = await applyDailyMessageConfigToAllTeamsAction(team.id);
      setResult(response);
      setApplyAllArmed(false);
      if (response.ok) router.refresh();
    });
  };

  const available = useMemo(
    () => messages.filter((message) => (
      message.active && (message.teamId === null || (team !== null && message.teamId === team.id))
    )),
    [messages, team],
  );
  const eligible = useMemo(() => available.filter((message) => (
    (
      draft.filterThemes.length === 0
      || draft.filterThemes.some((value) => normalize(value) === normalize(message.theme))
    )
    && (
      draft.filterTones.length === 0
      || draft.filterTones.some((value) => normalize(value) === normalize(message.tone))
    )
    && (
      draft.filterOrigins.length === 0
      || draft.filterOrigins.some((value) => normalize(value) === normalize(message.origin))
    )
    && (
      draft.filterCultures.length === 0
      || draft.filterCultures.some((value) => normalize(value) === normalize(message.culture))
    )
    && (
      draft.filterCountries.length === 0
      || draft.filterCountries.some((value) => normalize(value) === normalize(message.country))
    )
  )), [available, draft]);
  const options = {
    themes: unique(available.map((message) => message.theme)),
    tones: unique(available.map((message) => message.tone)),
    origins: unique(available.map((message) => message.origin)),
    cultures: unique(available.map((message) => message.culture)),
    countries: unique(available.map((message) => message.country)),
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    startTransition(async () => {
      setResult(null);
      const {
        appearanceBgColor, appearanceTextColor, appearanceFontFamily,
        appearanceFontScale, appearanceHeight, ...configData
      } = draft;
      const payload = {
        ...configData,
        appearance: {
          bgColor: appearanceBgColor,
          textColor: appearanceTextColor,
          fontFamily: appearanceFontFamily,
          fontScale: appearanceFontScale,
          height: appearanceHeight,
        },
      };
      const response = shared
        ? await saveSharedDailyMessageConfigAction(payload)
        : await saveDailyMessageConfigAction({ teamId: team?.id ?? '', ...payload });
      setResult(response);
      if (response.ok) router.refresh();
    });
  };

  const surprise = () => {
    if (eligible.length === 0) {
      setResult({ ok: false, error: 'Aucun message ne correspond aux filtres.' });
      return;
    }
    const chosen = eligible[Math.floor(Math.random() * eligible.length)];
    setDraft((current) => ({
      ...current,
      mode: 'MANUAL',
      manualMessageId: chosen?.id ?? null,
    }));
    setResult(null);
  };

  return (
    <Card className="space-y-5 p-4 sm:p-5">
      {shared && (
        <div>
          <h3 className="font-semibold">Bandeau partagé — toutes les équipes</h3>
          <p className="mt-1 text-sm text-muted">
            Une seule configuration pour tout le monde : l’enregistrement
            applique ces réglages à chaque équipe et remplace leurs
            personnalisations. Un message manuel ne peut être qu’un message
            commun.
          </p>
        </div>
      )}
      <div className="flex items-center gap-3">
        <span
          className="h-10 w-1.5 rounded-full"
          style={{ backgroundColor: previewTeam.color }}
          aria-hidden
        />
        <div className="min-w-0 flex-1">
          <h2 className="font-semibold">{previewTeam.name}</h2>
          <p className="text-xs text-muted">
            {eligible.length} message{eligible.length > 1 ? 's' : ''} disponible{eligible.length > 1 ? 's' : ''} avec ces critères
          </p>
        </div>
        <Pill tone={draft.enabled ? 'success' : 'neutral'}>
          {draft.enabled ? 'Visible' : 'Masqué'}
        </Pill>
      </div>

      <Feedback result={result} />

      <form onSubmit={submit} className="space-y-5">
        <div className="grid gap-3 md:grid-cols-[minmax(12rem,1fr)_13rem_10rem]">
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Titre <span className="font-normal text-muted">(facultatif)</span></span>
            <input
              maxLength={80}
              value={draft.label ?? ''}
              onChange={(event) => setDraft((current) => ({
                ...current,
                label: event.target.value || null,
              }))}
              className={inputClass}
              placeholder="Message du jour"
            />
            <span className="block text-xs text-muted">
              Vide, le panneau affiche seulement le message, sans séparateur.
            </span>
          </label>
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Sélection</span>
            <select
              value={draft.mode}
              onChange={(event) => setDraft((current) => ({
                ...current,
                mode: event.target.value as MessageMode,
              }))}
              className={inputClass}
            >
              <option value="DAILY_RANDOM">Tirage quotidien</option>
              <option value="MANUAL">Choix manuel</option>
            </select>
          </label>
          <div className="space-y-1.5">
            <span className="block text-sm font-medium">Affichage</span>
            <label className="flex h-10 items-center gap-2 rounded-control border border-line bg-sunken/40 px-3 text-sm font-medium">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(event) => setDraft((current) => ({
                  ...current,
                  enabled: event.target.checked,
                }))}
                className="h-4 w-4 accent-[var(--primary)]"
              />
              Afficher
            </label>
          </div>
        </div>

        <fieldset className="space-y-3 rounded-card border border-line bg-sunken/25 p-3.5">
          <legend className="px-1 text-sm font-medium">Apparence du bandeau</legend>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <label className="space-y-1.5">
              <span className="block text-sm font-medium">Fond <span className="font-normal text-muted">(facultatif)</span></span>
              <span className="flex h-10 items-center gap-2 rounded-control border border-line bg-raised px-2">
                <input
                  type="color"
                  aria-label="Couleur de fond du bandeau"
                  value={draft.appearanceBgColor ?? '#05080b'}
                  onChange={(event) => setDraft((current) => ({
                    ...current,
                    appearanceBgColor: event.target.value,
                  }))}
                  className="h-7 w-9 cursor-pointer rounded border-0 bg-transparent p-0"
                />
                <input
                  type="text"
                  aria-label="Code hexadécimal du fond"
                  maxLength={7}
                  placeholder="#05080b"
                  value={draft.appearanceBgColor ?? ''}
                  onChange={(event) => setDraft((current) => ({
                    ...current,
                    appearanceBgColor: event.target.value || null,
                  }))}
                  className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none"
                />
                <button
                  type="button"
                  onClick={() => setDraft((current) => ({ ...current, appearanceBgColor: null }))}
                  className="press text-xs font-medium text-muted hover:text-fg"
                >
                  Défaut
                </button>
              </span>
            </label>
            <label className="space-y-1.5">
              <span className="block text-sm font-medium">Texte <span className="font-normal text-muted">(facultatif)</span></span>
              <span className="flex h-10 items-center gap-2 rounded-control border border-line bg-raised px-2">
                <input
                  type="color"
                  aria-label="Couleur du texte du bandeau"
                  value={draft.appearanceTextColor ?? '#ffffff'}
                  onChange={(event) => setDraft((current) => ({
                    ...current,
                    appearanceTextColor: event.target.value,
                  }))}
                  className="h-7 w-9 cursor-pointer rounded border-0 bg-transparent p-0"
                />
                <input
                  type="text"
                  aria-label="Code hexadécimal du texte"
                  maxLength={7}
                  placeholder="#ffffff"
                  value={draft.appearanceTextColor ?? ''}
                  onChange={(event) => setDraft((current) => ({
                    ...current,
                    appearanceTextColor: event.target.value || null,
                  }))}
                  className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none"
                />
                <button
                  type="button"
                  onClick={() => setDraft((current) => ({ ...current, appearanceTextColor: null }))}
                  className="press text-xs font-medium text-muted hover:text-fg"
                >
                  Défaut
                </button>
              </span>
            </label>
            <label className="space-y-1.5">
              <span className="block text-sm font-medium">Police</span>
              <select
                value={draft.appearanceFontFamily}
                onChange={(event) => setDraft((current) => ({
                  ...current,
                  appearanceFontFamily: event.target.value as typeof draft.appearanceFontFamily,
                }))}
                className={inputClass}
              >
                <option value="SYSTEM">Police de l’application</option>
                <option value="SERIF">Avec empattements (serif)</option>
                <option value="MONO">Monospace</option>
                <option value="ROUNDED">Arrondie</option>
              </select>
            </label>
            <label className="space-y-1.5">
              <span className="block text-sm font-medium">Hauteur</span>
              <select
                value={draft.appearanceHeight}
                onChange={(event) => setDraft((current) => ({
                  ...current,
                  appearanceHeight: event.target.value as typeof draft.appearanceHeight,
                }))}
                className={inputClass}
              >
                <option value="COMPACT">Compacte</option>
                <option value="NORMAL">Normale</option>
                <option value="LARGE">Haute</option>
              </select>
            </label>
          </div>
          <label className="block space-y-1.5">
            <span className="flex items-center justify-between text-sm font-medium">
              Corps du texte
              <span className="tabular font-normal text-muted">{draft.appearanceFontScale} %</span>
            </span>
            <input
              type="range"
              min={70}
              max={160}
              step={5}
              value={draft.appearanceFontScale}
              onChange={(event) => setDraft((current) => ({
                ...current,
                appearanceFontScale: Number(event.target.value),
              }))}
              className="w-full accent-[var(--primary)]"
            />
            <span className="block text-xs text-muted">
              Entre 70 et 160 %. Une paire texte/fond illisible est automatiquement remplacée par l’encre calculée.
            </span>
          </label>
          <div aria-label="Aperçu en direct du bandeau">
            <DailyMessageLed
              items={[{
                teamId: `preview-${previewTeam.id}`,
                teamName: previewTeam.name,
                teamColor: previewTeam.color,
                teamAvatar: { kind: 'EMOJI', value: null, zoom: 1, offsetX: 0, offsetY: 0 },
                label: draft.label,
                appearance: {
                  bgColor: draft.appearanceBgColor,
                  textColor: draft.appearanceTextColor,
                  fontFamily: draft.appearanceFontFamily,
                  fontScale: draft.appearanceFontScale,
                  height: draft.appearanceHeight,
                },
                message: {
                  id: `preview-${previewTeam.id}`,
                  text: shared ? LED_PREVIEW_TEXT_SHARED : LED_PREVIEW_TEXT,
                },
              }]}
              canManage={false}
            />
          </div>
        </fieldset>

        <div className="rounded-card border border-line bg-sunken/30 p-3.5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <label className="min-w-0 flex-1 space-y-1.5">
              <span className="block text-sm font-medium">Message manuel</span>
              <select
                value={draft.manualMessageId ?? ''}
                disabled={draft.mode !== 'MANUAL'}
                onChange={(event) => setDraft((current) => ({
                  ...current,
                  manualMessageId: event.target.value || null,
                }))}
                className={inputClass}
              >
                <option value="">Choisir dans le catalogue…</option>
                {available.map((message) => (
                  <option key={message.id} value={message.id}>{message.text}</option>
                ))}
              </select>
            </label>
            <Button type="button" variant="secondary" onClick={surprise} className="shrink-0">
              <Shuffle className="h-4 w-4" aria-hidden />
              Une idée au hasard
            </Button>
          </div>
        </div>

        <details className="group rounded-card border border-line bg-raised p-3.5">
          <summary className="cursor-pointer list-none text-sm font-semibold">
            Filtres du tirage
            <span className="ml-2 text-xs font-normal text-muted">
              {[
                ...draft.filterThemes,
                ...draft.filterTones,
                ...draft.filterOrigins,
                ...draft.filterCultures,
                ...draft.filterCountries,
              ].length || 'aucun'}
            </span>
          </summary>
          <div className="mt-4 grid gap-4 lg:grid-cols-2">
            <FilterChips label="Thèmes" values={options.themes} selected={draft.filterThemes} onChange={(values) => setDraft((current) => ({ ...current, filterThemes: values }))} />
            <FilterChips label="Tons" values={options.tones} selected={draft.filterTones} onChange={(values) => setDraft((current) => ({ ...current, filterTones: values }))} />
            <FilterChips label="Origines" values={options.origins} selected={draft.filterOrigins} onChange={(values) => setDraft((current) => ({ ...current, filterOrigins: values }))} />
            <FilterChips label="Cultures" values={options.cultures} selected={draft.filterCultures} onChange={(values) => setDraft((current) => ({ ...current, filterCultures: values }))} />
            <FilterChips label="Pays" values={options.countries} selected={draft.filterCountries} onChange={(values) => setDraft((current) => ({ ...current, filterCountries: values }))} />
          </div>
        </details>

        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" loading={pending}>
            <Save className="h-4 w-4" aria-hidden />
            {shared ? 'Enregistrer pour toutes les équipes' : 'Enregistrer le bandeau'}
          </Button>
          {!shared && manageAll && (
            applyAllArmed ? (
              <span className="flex flex-wrap items-center gap-2">
                <span className="text-sm text-muted">
                  Appliquer ce bandeau (apparence, titre, filtres) à toutes les équipes ?
                </span>
                <Button type="button" variant="secondary" loading={pending} onClick={applyAll}>
                  Oui, appliquer partout
                </Button>
                <button
                  type="button"
                  className="press h-10 rounded-control px-4 text-sm font-medium text-muted hover:bg-sunken hover:text-fg"
                  onClick={() => setApplyAllArmed(false)}
                >
                  Annuler
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="press h-10 inline-flex items-center justify-center gap-2 rounded-control px-4 text-sm font-medium text-muted hover:bg-sunken hover:text-fg"
                onClick={() => { setApplyAllArmed(true); setResult(null); }}
              >
                <Layers className="h-4 w-4" aria-hidden />
                Appliquer à toutes les équipes
              </button>
            )
          )}
        </div>
      </form>
    </Card>
  );
}

const emptyDraft: MessageDraft = {
  teamId: null,
  text: '',
  origin: '',
  culture: '',
  country: '',
  theme: '',
  tone: '',
  active: true,
  author: '',
  source: '',
};

function MessageEditor({
  message,
  teams,
  manageAll,
  onClose,
}: {
  message: EditableDailyMessage | null;
  teams: EditableDailyMessageTeam[];
  manageAll: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const [draft, setDraft] = useState<MessageDraft>(
    message ? {
      teamId: message.teamId,
      text: message.text,
      origin: message.origin,
      culture: message.culture,
      country: message.country,
      theme: message.theme,
      tone: message.tone,
      active: message.active,
      author: message.author,
      source: message.source,
    } : {
      ...emptyDraft,
      teamId: manageAll ? null : teams[0]?.id ?? null,
    },
  );
  const [result, setResult] = useState<DailyMessageActionResult | null>(null);
  const [pending, startTransition] = useTransition();

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    startTransition(async () => {
      setResult(null);
      const response = message
        ? await updateDailyMessageAction(message.id, draft)
        : await createDailyMessageAction(draft);
      setResult(response);
      if (response.ok) {
        router.refresh();
        onClose();
      }
    });
  };

  return (
    <Card className="space-y-4 border-primary/20 p-4 sm:p-5">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="font-semibold">
            {message ? 'Modifier le message' : 'Ajouter un message'}
          </h3>
          <p className="text-xs text-muted">
            Les champs de classement restent libres et deviennent immédiatement des filtres.
          </p>
        </div>
        <Button type="button" variant="ghost" size="sm" onClick={onClose} aria-label="Fermer l’éditeur">
          <X className="h-4 w-4" aria-hidden />
        </Button>
      </div>
      <Feedback result={result} />
      <form onSubmit={submit} className="space-y-4">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">Texte</span>
          <textarea
            required
            maxLength={500}
            rows={3}
            value={draft.text}
            onChange={(event) => setDraft((current) => ({ ...current, text: event.target.value }))}
            className="w-full resize-y rounded-control border border-line bg-raised px-3 py-2 text-sm text-fg outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/15"
          />
          <span className="block text-right text-[0.68rem] text-faint">{draft.text.length}/500</span>
        </label>

        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Portée</span>
            <select
              value={draft.teamId ?? ''}
              onChange={(event) => setDraft((current) => ({ ...current, teamId: event.target.value || null }))}
              className={inputClass}
            >
              {manageAll && <option value="">Catalogue commun</option>}
              {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
            </select>
          </label>
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Thème</span>
            <input required maxLength={80} value={draft.theme} onChange={(event) => setDraft((current) => ({ ...current, theme: event.target.value }))} className={inputClass} placeholder="Équipe, optimisme…" />
          </label>
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Ton</span>
            <input required maxLength={80} value={draft.tone} onChange={(event) => setDraft((current) => ({ ...current, tone: event.target.value }))} className={inputClass} placeholder="Sagesse, humour…" />
          </label>
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Origine</span>
            <input maxLength={100} value={draft.origin ?? ''} onChange={(event) => setDraft((current) => ({ ...current, origin: event.target.value }))} className={inputClass} placeholder="Proverbe traditionnel…" />
          </label>
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Culture</span>
            <input maxLength={100} value={draft.culture ?? ''} onChange={(event) => setDraft((current) => ({ ...current, culture: event.target.value }))} className={inputClass} placeholder="Japonaise, Bamiléké…" />
          </label>
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Pays</span>
            <input maxLength={100} value={draft.country ?? ''} onChange={(event) => setDraft((current) => ({ ...current, country: event.target.value }))} className={inputClass} />
          </label>
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Auteur</span>
            <input maxLength={120} value={draft.author ?? ''} onChange={(event) => setDraft((current) => ({ ...current, author: event.target.value }))} className={inputClass} />
          </label>
          <label className="space-y-1.5 sm:col-span-2">
            <span className="block text-sm font-medium">Source</span>
            <input maxLength={240} value={draft.source ?? ''} onChange={(event) => setDraft((current) => ({ ...current, source: event.target.value }))} className={inputClass} />
          </label>
        </div>

        <div className="flex flex-wrap gap-3">
          <label className="flex min-h-10 items-center gap-2 rounded-control border border-line bg-sunken/40 px-3 text-sm font-medium">
            <input type="checkbox" checked={draft.active} onChange={(event) => setDraft((current) => ({ ...current, active: event.target.checked }))} className="h-4 w-4 accent-[var(--primary)]" />
            Actif
          </label>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button type="submit" loading={pending}>
            <Save className="h-4 w-4" aria-hidden />
            {message ? 'Enregistrer' : 'Ajouter au catalogue'}
          </Button>
          <Button type="button" variant="ghost" onClick={onClose} disabled={pending}>
            Annuler
          </Button>
        </div>
      </form>
    </Card>
  );
}

function Catalog({
  manageAll,
  teams,
  messages,
}: Pick<Props, 'manageAll' | 'teams' | 'messages'>) {
  const router = useRouter();
  const [search, setSearch] = useState('');
  const [teamFilter, setTeamFilter] = useState('all');
  const [themeFilter, setThemeFilter] = useState('all');
  const [toneFilter, setToneFilter] = useState('all');
  const [countryFilter, setCountryFilter] = useState('all');
  const [editing, setEditing] = useState<EditableDailyMessage | 'new' | null>(null);
  const [result, setResult] = useState<DailyMessageActionResult | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const filtered = useMemo(() => {
    const needle = normalize(search);
    return messages.filter((message) => (
      (
        !needle
        || [
          message.text, message.theme, message.tone, message.origin,
          message.culture, message.country, message.author,
        ].some((value) => normalize(value).includes(needle))
      )
      && (
        teamFilter === 'all'
        || (teamFilter === 'shared' ? message.teamId === null : message.teamId === teamFilter)
      )
      && (themeFilter === 'all' || message.theme === themeFilter)
      && (toneFilter === 'all' || message.tone === toneFilter)
      && (countryFilter === 'all' || message.country === countryFilter)
    ));
  }, [
    countryFilter,
    messages,
    search,
    teamFilter,
    themeFilter,
    toneFilter,
  ]);

  const remove = (message: EditableDailyMessage) => {
    if (deletingId !== message.id) {
      setDeletingId(message.id);
      return;
    }
    startTransition(async () => {
      const response = await deleteDailyMessageAction(message.id);
      setResult(response);
      setDeletingId(null);
      if (response.ok) router.refresh();
    });
  };

  return (
    <section className="space-y-4" aria-labelledby="daily-message-catalog-title">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 id="daily-message-catalog-title" className="text-lg font-semibold">Catalogue</h2>
          <p className="text-sm text-muted">{filtered.length} sur {messages.length} messages</p>
          <p className="mt-1 text-xs text-muted">
            Recherchez, classez et modifiez les contenus proposés dans les bandeaux.
          </p>
        </div>
        <Button
          type="button"
          onClick={() => setEditing('new')}
          disabled={!manageAll && teams.length === 0}
        >
          <Plus className="h-4 w-4" aria-hidden />
          Ajouter
        </Button>
      </div>

      <Feedback result={result} />

      {editing && (
        <MessageEditor
          key={editing === 'new' ? 'new' : editing.id}
          message={editing === 'new' ? null : editing}
          teams={teams}
          manageAll={manageAll}
          onClose={() => setEditing(null)}
        />
      )}

      <Card className="grid gap-2.5 p-3 sm:grid-cols-2 xl:grid-cols-6">
        <label className="relative sm:col-span-2 xl:col-span-2">
          <Search className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-faint" aria-hidden />
          <span className="sr-only">Rechercher</span>
          <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Rechercher un texte, une culture…" className={`${inputClass} pl-9`} />
        </label>
        <select aria-label="Filtrer par portée" value={teamFilter} onChange={(event) => setTeamFilter(event.target.value)} className={inputClass}>
          <option value="all">Toutes les portées</option>
          <option value="shared">Catalogue commun</option>
          {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
        </select>
        <select aria-label="Filtrer par thème" value={themeFilter} onChange={(event) => setThemeFilter(event.target.value)} className={inputClass}>
          <option value="all">Tous les thèmes</option>
          {unique(messages.map((message) => message.theme)).map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
        <select aria-label="Filtrer par ton" value={toneFilter} onChange={(event) => setToneFilter(event.target.value)} className={inputClass}>
          <option value="all">Tous les tons</option>
          {unique(messages.map((message) => message.tone)).map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
        <select aria-label="Filtrer par pays" value={countryFilter} onChange={(event) => setCountryFilter(event.target.value)} className={inputClass}>
          <option value="all">Tous les pays</option>
          {unique(messages.map((message) => message.country)).map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
      </Card>

      <div className="grid gap-3 lg:grid-cols-2">
        {filtered.map((message) => {
          return (
          <Card key={message.id} className={cn('p-4', !message.active && 'opacity-65')}>
            <div className="flex items-start gap-3">
              <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-control bg-primary-soft text-primary-ink">
                {message.country ? <Globe2 className="h-4 w-4" aria-hidden /> : <BookOpenText className="h-4 w-4" aria-hidden />}
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium leading-relaxed">« {message.text} »</p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <Pill>{message.theme}</Pill>
                  <Pill>{message.tone}</Pill>
                  {message.country && <Pill>{message.country}</Pill>}
                  {!message.active && <Pill tone="neutral">Inactif</Pill>}
                </div>
                <p className="mt-2 text-xs text-muted">
                  {message.team?.name ?? 'Catalogue commun'}
                  {message.author ? ` · ${message.author}` : ''}
                </p>
              </div>
            </div>
            {message.editable && (
              <div className="mt-3 flex flex-wrap justify-end gap-1 border-t border-line pt-2.5">
                <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(message)}>
                  <Pencil className="h-3.5 w-3.5" aria-hidden />
                  Modifier
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => remove(message)}
                  className="text-danger hover:bg-danger-soft"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden />
                  {deletingId === message.id ? 'Confirmer' : 'Supprimer'}
                </Button>
              </div>
            )}
          </Card>
          );
        })}
      </div>

      {filtered.length === 0 && (
        <Card className="py-10 text-center">
          <p className="font-medium">Aucun message ne correspond aux filtres.</p>
          <p className="mt-1 text-sm text-muted">Élargissez la recherche ou ajoutez un contenu.</p>
        </Card>
      )}
    </section>
  );
}

export function DailyMessageManager({
  manageAll,
  featureEnabled,
  teams,
  messages,
  sharedConfig,
}: Props) {
  const [selectedScope, setSelectedScope] = useState(
    teams.length > 1 ? ALL_TEAMS_VALUE : teams[0]?.id ?? '',
  );
  const allTeamsSelected = teams.length > 1 && selectedScope === ALL_TEAMS_VALUE;
  const selectedTeam = allTeamsSelected
    ? null
    : teams.find((team) => team.id === selectedScope) ?? teams[0];

  return (
    <div className="space-y-8">
      <FeatureSwitch enabled={featureEnabled} canToggle={manageAll} />

      <section className="space-y-3" aria-labelledby="team-banner-title">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h2 id="team-banner-title" className="flex items-center gap-2 text-lg font-semibold">
              <RadioTower className="h-5 w-5 text-primary-ink" aria-hidden />
              Bandeaux des équipes
            </h2>
            <p className="text-sm text-muted">
              Réglez une équipe en détail ou affectez le même message à toutes.
            </p>
          </div>
          {teams.length > 1 && (
            <label className="space-y-1">
              <span className="block text-xs font-semibold text-muted">Portée</span>
              <select
                value={selectedScope}
                onChange={(event) => setSelectedScope(event.target.value)}
                className={`${inputClass} min-w-56`}
              >
                <option value={ALL_TEAMS_VALUE}>
                  {manageAll ? 'Toutes les équipes' : 'Toutes mes équipes'} ({teams.length})
                </option>
                {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
              </select>
            </label>
          )}
        </div>

        {allTeamsSelected ? (
          <TeamBannerConfig
            team={null}
            sharedConfig={sharedConfig}
            messages={messages}
          />
        ) : selectedTeam ? (
          <TeamBannerConfig key={selectedTeam.id} team={selectedTeam} messages={messages} manageAll={manageAll} />
        ) : (
          <Card className="py-8 text-center">
            <p className="font-medium">Aucune équipe à gérer.</p>
            <p className="mt-1 text-sm text-muted">
              Un manager voit seulement les équipes dont il est responsable.
            </p>
          </Card>
        )}
      </section>

      <Catalog manageAll={manageAll} teams={teams} messages={messages} />
    </div>
  );
}
