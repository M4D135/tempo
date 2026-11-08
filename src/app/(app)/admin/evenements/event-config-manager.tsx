'use client';

import { FormEvent, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  BellRing,
  CalendarCog,
  Plus,
  Save,
  Trash2,
} from 'lucide-react';
import { Alert, Button, Card, Pill } from '@/components/ui';
import {
  createCalendarEventReminderOptionAction,
  createCalendarEventTypeAction,
  deleteCalendarEventReminderOptionAction,
  deleteCalendarEventTypeAction,
  updateCalendarEventReminderOptionAction,
  updateCalendarEventTypeAction,
  type AdminResult,
} from '../../calendrier/calendar-event-actions';

export interface EditableEventType {
  id: string;
  label: string;
  emoji: string;
  color: string;
  active: boolean;
  sortOrder: number;
}

export interface EditableEventReminder {
  id: string;
  daysBefore: number;
  label: string;
  active: boolean;
  sortOrder: number;
}

interface EventConfigManagerProps {
  eventTypes: EditableEventType[];
  reminderOptions: EditableEventReminder[];
}

const inputClass =
  'h-10 w-full rounded-control border border-line bg-raised px-3 text-sm text-fg outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/15 disabled:cursor-not-allowed disabled:opacity-60';

function nextSortOrder(items: Array<{ sortOrder: number }>): number {
  const highest = items.reduce(
    (maximum, item) => Math.max(maximum, item.sortOrder),
    0,
  );
  return Math.min(10_000, highest + 10);
}

function itemKey(item: EditableEventType | EditableEventReminder): string {
  return Object.values(item).join('');
}

function Feedback({ result }: { result: AdminResult | null }) {
  if (!result) return null;
  return (
    <div aria-live="polite">
      <Alert level={result.ok ? 'success' : 'danger'}>
        {result.ok ? result.message : result.error}
      </Alert>
    </div>
  );
}

function ActiveField({
  id,
  checked,
  disabled,
  onChange,
}: {
  id: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (active: boolean) => void;
}) {
  return (
    <label
      htmlFor={id}
      className="flex min-h-10 cursor-pointer items-center gap-3 rounded-control border border-line bg-sunken/45 px-3 text-sm"
    >
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className="h-4 w-4 rounded accent-[var(--primary)]"
      />
      <span className="font-medium">{checked ? 'Actif' : 'Inactif'}</span>
    </label>
  );
}

function DeleteConfirmation({
  subject,
  pending,
  onCancel,
  onConfirm,
}: {
  subject: string;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex flex-col gap-3 rounded-control border border-danger/25 bg-danger-soft p-3 sm:flex-row sm:items-center sm:justify-between"
    >
      <p className="text-sm text-fg">
        Supprimer définitivement « {subject} » ? Les éléments déjà utilisés devront
        être désactivés plutôt que supprimés.
      </p>
      <div className="flex shrink-0 gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          Annuler
        </Button>
        <Button
          type="button"
          variant="danger"
          size="sm"
          loading={pending}
          onClick={onConfirm}
        >
          Supprimer
        </Button>
      </div>
    </div>
  );
}

function CreateEventType({
  suggestedOrder,
}: {
  suggestedOrder: number;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<AdminResult | null>(null);
  const [draft, setDraft] = useState({
    label: '',
    emoji: '',
    color: '#5B5BD6',
    active: true,
    sortOrder: suggestedOrder,
  });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    startTransition(async () => {
      setResult(null);
      const response = await createCalendarEventTypeAction(draft);
      setResult(response);
      if (response.ok) {
        setDraft((current) => ({
          ...current,
          label: '',
          emoji: '',
          sortOrder: Math.min(10_000, current.sortOrder + 10),
        }));
        setOpen(false);
        router.refresh();
      }
    });
  };

  if (!open) {
    return (
      <div className="space-y-3">
        <Feedback result={result} />
        <Button
          type="button"
          variant="secondary"
          onClick={() => {
            setResult(null);
            setOpen(true);
          }}
        >
          <Plus className="h-4 w-4" aria-hidden />
          Ajouter un type
        </Button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-4 rounded-card border border-line bg-sunken/35 p-4">
      <div>
        <h3 className="font-semibold">Nouveau type</h3>
        <p className="mt-0.5 text-sm text-muted">
          Son libellé, son symbole et sa couleur seront proposés dans le calendrier.
        </p>
      </div>
      <Feedback result={result} />
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-[minmax(12rem,1fr)_8rem_8rem_7rem_8rem]">
        <label className="space-y-1.5">
          <span className="block text-sm font-medium">Libellé</span>
          <input
            required
            maxLength={80}
            value={draft.label}
            disabled={pending}
            onChange={(event) =>
              setDraft((current) => ({ ...current, label: event.target.value }))
            }
            className={inputClass}
          />
        </label>
        <label className="space-y-1.5">
          <span className="block text-sm font-medium">Emoji</span>
          <input
            required
            maxLength={16}
            value={draft.emoji}
            disabled={pending}
            onChange={(event) =>
              setDraft((current) => ({ ...current, emoji: event.target.value }))
            }
            className={inputClass}
            inputMode="text"
          />
        </label>
        <label className="space-y-1.5">
          <span className="block text-sm font-medium">Couleur</span>
          <input
            type="color"
            value={draft.color}
            disabled={pending}
            onChange={(event) =>
              setDraft((current) => ({ ...current, color: event.target.value }))
            }
            className="h-10 w-full rounded-control border border-line bg-raised p-1"
          />
        </label>
        <label className="space-y-1.5">
          <span className="block text-sm font-medium">Ordre</span>
          <input
            type="number"
            min={0}
            max={10_000}
            required
            value={draft.sortOrder}
            disabled={pending}
            onChange={(event) =>
              setDraft((current) => ({
                ...current,
                sortOrder: Number(event.target.value),
              }))
            }
            className={inputClass}
          />
        </label>
        <div className="space-y-1.5">
          <span className="block text-sm font-medium">Disponibilité</span>
          <ActiveField
            id="new-event-type-active"
            checked={draft.active}
            disabled={pending}
            onChange={(active) => setDraft((current) => ({ ...current, active }))}
          />
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" loading={pending}>
          <Plus className="h-4 w-4" aria-hidden />
          Créer
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={pending}
          onClick={() => {
            setOpen(false);
            setResult(null);
          }}
        >
          Annuler
        </Button>
      </div>
    </form>
  );
}

function EventTypeEditor({ item }: { item: EditableEventType }) {
  const router = useRouter();
  const [draft, setDraft] = useState(item);
  const [result, setResult] = useState<AdminResult | null>(null);
  const [saving, startSaving] = useTransition();
  const [deleting, startDeleting] = useTransition();
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    startSaving(async () => {
      setResult(null);
      const response = await updateCalendarEventTypeAction(item.id, {
        label: draft.label,
        emoji: draft.emoji,
        color: draft.color,
        active: draft.active,
        sortOrder: draft.sortOrder,
      });
      setResult(response);
      if (response.ok) router.refresh();
    });
  };

  const remove = () => {
    startDeleting(async () => {
      setResult(null);
      const response = await deleteCalendarEventTypeAction(item.id);
      setResult(response);
      if (response.ok) {
        setConfirmingDelete(false);
        router.refresh();
      }
    });
  };

  return (
    <Card className="space-y-4 p-4">
      <form onSubmit={save} className="space-y-4">
        <div className="flex items-center gap-3">
          <span
            aria-hidden
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-control border border-line text-2xl"
            style={{
              backgroundColor: `color-mix(in srgb, ${draft.color} 22%, var(--bg-raised))`,
            }}
          >
            {draft.emoji}
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="truncate font-semibold">{item.label}</h3>
            <p className="text-xs text-muted">Ordre {item.sortOrder}</p>
          </div>
          <Pill tone={draft.active ? 'success' : 'neutral'}>
            {draft.active ? 'Actif' : 'Inactif'}
          </Pill>
        </div>

        <Feedback result={result} />

        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-[minmax(12rem,1fr)_8rem_8rem_7rem_8rem]">
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Libellé</span>
            <input
              required
              maxLength={80}
              value={draft.label}
              disabled={saving || deleting}
              onChange={(event) =>
                setDraft((current) => ({ ...current, label: event.target.value }))
              }
              className={inputClass}
            />
          </label>
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Emoji</span>
            <input
              required
              maxLength={16}
              value={draft.emoji}
              disabled={saving || deleting}
              onChange={(event) =>
                setDraft((current) => ({ ...current, emoji: event.target.value }))
              }
              className={inputClass}
            />
          </label>
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Couleur</span>
            <input
              type="color"
              value={draft.color}
              disabled={saving || deleting}
              onChange={(event) =>
                setDraft((current) => ({ ...current, color: event.target.value }))
              }
              className="h-10 w-full rounded-control border border-line bg-raised p-1"
            />
          </label>
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Ordre</span>
            <input
              type="number"
              min={0}
              max={10_000}
              required
              value={draft.sortOrder}
              disabled={saving || deleting}
              onChange={(event) =>
                setDraft((current) => ({
                  ...current,
                  sortOrder: Number(event.target.value),
                }))
              }
              className={inputClass}
            />
          </label>
          <div className="space-y-1.5">
            <span className="block text-sm font-medium">Disponibilité</span>
            <ActiveField
              id={`event-type-active-${item.id}`}
              checked={draft.active}
              disabled={saving || deleting}
              onChange={(active) =>
                setDraft((current) => ({ ...current, active }))
              }
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
          <Button type="submit" variant="secondary" loading={saving} disabled={deleting}>
            <Save className="h-4 w-4" aria-hidden />
            Enregistrer
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={saving || deleting}
            onClick={() => {
              setResult(null);
              setConfirmingDelete(true);
            }}
            className="text-danger hover:bg-danger-soft"
            aria-label={`Supprimer le type ${item.label}`}
          >
            <Trash2 className="h-4 w-4" aria-hidden />
            Supprimer
          </Button>
        </div>
      </form>

      {confirmingDelete && (
        <DeleteConfirmation
          subject={item.label}
          pending={deleting}
          onCancel={() => setConfirmingDelete(false)}
          onConfirm={remove}
        />
      )}
    </Card>
  );
}

function CreateReminder({
  suggestedOrder,
}: {
  suggestedOrder: number;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<AdminResult | null>(null);
  const [draft, setDraft] = useState({
    daysBefore: '',
    label: '',
    active: true,
    sortOrder: suggestedOrder,
  });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    startTransition(async () => {
      setResult(null);
      const response = await createCalendarEventReminderOptionAction({
        ...draft,
        daysBefore: Number(draft.daysBefore),
      });
      setResult(response);
      if (response.ok) {
        setDraft((current) => ({
          ...current,
          daysBefore: '',
          label: '',
          sortOrder: Math.min(10_000, current.sortOrder + 10),
        }));
        setOpen(false);
        router.refresh();
      }
    });
  };

  if (!open) {
    return (
      <div className="space-y-3">
        <Feedback result={result} />
        <Button
          type="button"
          variant="secondary"
          onClick={() => {
            setResult(null);
            setOpen(true);
          }}
        >
          <Plus className="h-4 w-4" aria-hidden />
          Ajouter un rappel
        </Button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-4 rounded-card border border-line bg-sunken/35 p-4">
      <div>
        <h3 className="font-semibold">Nouvelle option de rappel</h3>
        <p className="mt-0.5 text-sm text-muted">
          Le délai est exprimé en jours avant chaque occurrence.
        </p>
      </div>
      <Feedback result={result} />
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-[9rem_minmax(12rem,1fr)_7rem_8rem]">
        <label className="space-y-1.5">
          <span className="block text-sm font-medium">Jours avant</span>
          <input
            type="number"
            min={0}
            max={366}
            required
            value={draft.daysBefore}
            disabled={pending}
            onChange={(event) =>
              setDraft((current) => ({
                ...current,
                daysBefore: event.target.value,
              }))
            }
            className={inputClass}
          />
        </label>
        <label className="space-y-1.5">
          <span className="block text-sm font-medium">Libellé</span>
          <input
            required
            maxLength={80}
            value={draft.label}
            disabled={pending}
            onChange={(event) =>
              setDraft((current) => ({ ...current, label: event.target.value }))
            }
            className={inputClass}
          />
        </label>
        <label className="space-y-1.5">
          <span className="block text-sm font-medium">Ordre</span>
          <input
            type="number"
            min={0}
            max={10_000}
            required
            value={draft.sortOrder}
            disabled={pending}
            onChange={(event) =>
              setDraft((current) => ({
                ...current,
                sortOrder: Number(event.target.value),
              }))
            }
            className={inputClass}
          />
        </label>
        <div className="space-y-1.5">
          <span className="block text-sm font-medium">Disponibilité</span>
          <ActiveField
            id="new-event-reminder-active"
            checked={draft.active}
            disabled={pending}
            onChange={(active) => setDraft((current) => ({ ...current, active }))}
          />
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" loading={pending}>
          <Plus className="h-4 w-4" aria-hidden />
          Créer
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={pending}
          onClick={() => {
            setOpen(false);
            setResult(null);
          }}
        >
          Annuler
        </Button>
      </div>
    </form>
  );
}

function ReminderEditor({ item }: { item: EditableEventReminder }) {
  const router = useRouter();
  const [draft, setDraft] = useState(item);
  const [result, setResult] = useState<AdminResult | null>(null);
  const [saving, startSaving] = useTransition();
  const [deleting, startDeleting] = useTransition();
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    startSaving(async () => {
      setResult(null);
      const response = await updateCalendarEventReminderOptionAction(item.id, {
        daysBefore: draft.daysBefore,
        label: draft.label,
        active: draft.active,
        sortOrder: draft.sortOrder,
      });
      setResult(response);
      if (response.ok) router.refresh();
    });
  };

  const remove = () => {
    startDeleting(async () => {
      setResult(null);
      const response = await deleteCalendarEventReminderOptionAction(item.id);
      setResult(response);
      if (response.ok) {
        setConfirmingDelete(false);
        router.refresh();
      }
    });
  };

  return (
    <Card className="space-y-4 p-4">
      <form onSubmit={save} className="space-y-4">
        <div className="flex items-center gap-3">
          <span
            aria-hidden
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-control bg-primary-soft text-primary-ink"
          >
            <BellRing className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="truncate font-semibold">{item.label}</h3>
            <p className="text-xs text-muted">
              {item.daysBefore === 0
                ? 'Le jour de l’événement'
                : `${item.daysBefore} jour${item.daysBefore > 1 ? 's' : ''} avant`}
            </p>
          </div>
          <Pill tone={draft.active ? 'success' : 'neutral'}>
            {draft.active ? 'Actif' : 'Inactif'}
          </Pill>
        </div>

        <Feedback result={result} />

        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-[9rem_minmax(12rem,1fr)_7rem_8rem]">
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Jours avant</span>
            <input
              type="number"
              min={0}
              max={366}
              required
              value={draft.daysBefore}
              disabled={saving || deleting}
              onChange={(event) =>
                setDraft((current) => ({
                  ...current,
                  daysBefore: Number(event.target.value),
                }))
              }
              className={inputClass}
            />
          </label>
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Libellé</span>
            <input
              required
              maxLength={80}
              value={draft.label}
              disabled={saving || deleting}
              onChange={(event) =>
                setDraft((current) => ({ ...current, label: event.target.value }))
              }
              className={inputClass}
            />
          </label>
          <label className="space-y-1.5">
            <span className="block text-sm font-medium">Ordre</span>
            <input
              type="number"
              min={0}
              max={10_000}
              required
              value={draft.sortOrder}
              disabled={saving || deleting}
              onChange={(event) =>
                setDraft((current) => ({
                  ...current,
                  sortOrder: Number(event.target.value),
                }))
              }
              className={inputClass}
            />
          </label>
          <div className="space-y-1.5">
            <span className="block text-sm font-medium">Disponibilité</span>
            <ActiveField
              id={`event-reminder-active-${item.id}`}
              checked={draft.active}
              disabled={saving || deleting}
              onChange={(active) =>
                setDraft((current) => ({ ...current, active }))
              }
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
          <Button type="submit" variant="secondary" loading={saving} disabled={deleting}>
            <Save className="h-4 w-4" aria-hidden />
            Enregistrer
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={saving || deleting}
            onClick={() => {
              setResult(null);
              setConfirmingDelete(true);
            }}
            className="text-danger hover:bg-danger-soft"
            aria-label={`Supprimer le rappel ${item.label}`}
          >
            <Trash2 className="h-4 w-4" aria-hidden />
            Supprimer
          </Button>
        </div>
      </form>

      {confirmingDelete && (
        <DeleteConfirmation
          subject={item.label}
          pending={deleting}
          onCancel={() => setConfirmingDelete(false)}
          onConfirm={remove}
        />
      )}
    </Card>
  );
}

export function EventConfigManager({
  eventTypes,
  reminderOptions,
}: EventConfigManagerProps) {
  return (
    <div className="space-y-8">
      <section aria-labelledby="event-types-title" className="space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <CalendarCog className="h-5 w-5 text-primary-ink" aria-hidden />
              <h2 id="event-types-title" className="text-lg font-semibold">
                Types d’événement
              </h2>
            </div>
            <p className="mt-1 text-sm text-muted">
              Libellés, symboles, couleurs et ordre affichés aux utilisateurs.
            </p>
          </div>
          <Pill tone="neutral">
            {eventTypes.length} type{eventTypes.length > 1 ? 's' : ''}
          </Pill>
        </div>

        <CreateEventType suggestedOrder={nextSortOrder(eventTypes)} />

        {eventTypes.length === 0 ? (
          <Card className="border-dashed text-center">
            <p className="font-medium">Aucun type configuré</p>
            <p className="mt-1 text-sm text-muted">
              Créez un type pour permettre la création d’événements.
            </p>
          </Card>
        ) : (
          <div className="grid gap-3">
            {eventTypes.map((item) => (
              <EventTypeEditor key={itemKey(item)} item={item} />
            ))}
          </div>
        )}
      </section>

      <section aria-labelledby="event-reminders-title" className="space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <BellRing className="h-5 w-5 text-primary-ink" aria-hidden />
              <h2 id="event-reminders-title" className="text-lg font-semibold">
                Options de rappel
              </h2>
            </div>
            <p className="mt-1 text-sm text-muted">
              Délais proposés lors de la création d’un événement.
            </p>
          </div>
          <Pill tone="neutral">
            {reminderOptions.length} rappel{reminderOptions.length > 1 ? 's' : ''}
          </Pill>
        </div>

        <CreateReminder suggestedOrder={nextSortOrder(reminderOptions)} />

        {reminderOptions.length === 0 ? (
          <Card className="border-dashed text-center">
            <p className="font-medium">Aucune option de rappel</p>
            <p className="mt-1 text-sm text-muted">
              Les événements restent disponibles sans notification programmée.
            </p>
          </Card>
        ) : (
          <div className="grid gap-3">
            {reminderOptions.map((item) => (
              <ReminderEditor key={itemKey(item)} item={item} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
