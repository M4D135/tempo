'use client';

import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  Bell,
  CalendarPlus,
  ChevronDown,
  Pencil,
  Plus,
  Repeat2,
  Trash2,
  X,
} from 'lucide-react';
import { Button, cn } from '@/components/ui';
import { Modal } from '@/components/modal';
import {
  TEAM_EVENT_RECURRENCE_LABELS,
  type TeamEventRecurrence,
} from '@/lib/team-event-presentation';
import {
  createCalendarEventAction,
  deleteCalendarEventAction,
  updateCalendarEventAction,
} from './calendar-event-actions';

type DayPart = 'FULL' | 'MORNING' | 'AFTERNOON';

export interface TeamEventManagerTeam {
  id: string;
  name: string;
  color: string;
}

export interface TeamEventManagerType {
  id: string;
  label: string;
  emoji: string;
  color: string;
  active: boolean;
}

export interface TeamEventManagerReminder {
  id: string;
  label: string;
  daysBefore: number;
  active: boolean;
}

export interface TeamEventManagerEvent {
  id: string;
  teamId: string;
  eventTypeId: string;
  reminderOptionId: string | null;
  title: string;
  description: string | null;
  startDate: string;
  endDate: string;
  startPart: DayPart;
  endPart: DayPart;
  recurrence: TeamEventRecurrence;
  recurrenceInterval: number;
  recurrenceUntil: string | null;
}

interface EventForm {
  /** Équipe de l'événement en cours de modification (édition = une équipe). */
  teamId: string;
  /** Équipes ciblées à la création (multi-sélection, un événement par équipe). */
  teamIds: string[];
  eventTypeId: string;
  reminderOptionId: string;
  title: string;
  description: string;
  startDate: string;
  endDate: string;
  startPart: DayPart;
  endPart: DayPart;
  recurrence: TeamEventRecurrence;
  recurrenceInterval: number;
  recurrenceUntil: string;
}

const PART_OPTIONS: Array<{ value: DayPart; label: string }> = [
  { value: 'FULL', label: 'Journée entière' },
  { value: 'MORNING', label: 'Matin' },
  { value: 'AFTERNOON', label: 'Après-midi' },
];

const RANGE_START_OPTIONS: Array<{ value: 'FULL' | 'AFTERNOON'; label: string }> = [
  { value: 'FULL', label: 'Dès le matin' },
  { value: 'AFTERNOON', label: 'À partir de l’après-midi' },
];

const RANGE_END_OPTIONS: Array<{ value: 'FULL' | 'MORNING'; label: string }> = [
  { value: 'FULL', label: 'Jusqu’à la fin de journée' },
  { value: 'MORNING', label: 'Jusqu’à midi' },
];

function newForm(
  teams: readonly TeamEventManagerTeam[],
  eventTypes: readonly TeamEventManagerType[],
  defaultDate: string,
  preferredTeamId: string | null,
): EventForm {
  const defaultTeamId = teams.some((team) => team.id === preferredTeamId)
    ? preferredTeamId!
    : teams[0]?.id ?? '';
  return {
    teamId: defaultTeamId,
    teamIds: defaultTeamId ? [defaultTeamId] : [],
    eventTypeId: eventTypes.find((eventType) => eventType.active)?.id ?? '',
    reminderOptionId: '',
    title: '',
    description: '',
    startDate: defaultDate,
    endDate: defaultDate,
    startPart: 'FULL',
    endPart: 'FULL',
    recurrence: 'NONE',
    recurrenceInterval: 1,
    recurrenceUntil: '',
  };
}

function formFromEvent(event: TeamEventManagerEvent): EventForm {
  return {
    teamId: event.teamId,
    teamIds: [event.teamId],
    eventTypeId: event.eventTypeId,
    reminderOptionId: event.reminderOptionId ?? '',
    title: event.title,
    description: event.description ?? '',
    startDate: event.startDate,
    endDate: event.endDate,
    startPart: event.startPart,
    endPart: event.endPart,
    recurrence: event.recurrence,
    recurrenceInterval: event.recurrenceInterval,
    recurrenceUntil: event.recurrenceUntil ?? '',
  };
}

function civilDateLabel(date: string): string {
  return new Intl.DateTimeFormat('fr-FR', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(`${date}T00:00:00Z`));
}

function compactRecurrenceLabel(event: TeamEventManagerEvent): string {
  if (event.recurrence === 'NONE') return 'Une fois';
  if (event.recurrenceInterval === 1) {
    return TEAM_EVENT_RECURRENCE_LABELS[event.recurrence];
  }
  if (event.recurrence === 'WEEKLY') {
    return `Toutes les ${event.recurrenceInterval} semaines`;
  }
  if (event.recurrence === 'MONTHLY') {
    return `Tous les ${event.recurrenceInterval} mois`;
  }
  return `Tous les ${event.recurrenceInterval} ans`;
}

function TeamMultiSelect({
  teams,
  selectedIds,
  onChange,
}: {
  teams: readonly TeamEventManagerTeam[];
  selectedIds: readonly string[];
  onChange: (ids: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  const toggle = (teamId: string) => {
    onChange(
      selectedIds.includes(teamId)
        ? selectedIds.filter((id) => id !== teamId)
        : [...selectedIds, teamId],
    );
  };
  const allSelected = selectedIds.length === teams.length && teams.length > 0;

  const label = selectedIds.length === 0
    ? 'Choisir une ou plusieurs équipes'
    : selectedIds.length === 1
      ? teams.find((team) => team.id === selectedIds[0])?.name ?? '1 équipe'
      : `${selectedIds.length} équipes`;

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-haspopup="listbox"
        className="flex h-10 w-full items-center justify-between gap-2 rounded-control border border-line bg-raised px-3 text-left text-sm"
      >
        <span className={cn('truncate', selectedIds.length === 0 && 'text-muted')}>{label}</span>
        <ChevronDown className={cn('h-4 w-4 shrink-0 text-muted transition-transform', open && 'rotate-180')} aria-hidden />
      </button>
      {open && (
        <div
          role="listbox"
          aria-multiselectable
          className="absolute z-20 mt-1 max-h-64 w-full overflow-y-auto rounded-control border border-line bg-raised p-1.5 shadow-pop"
        >
          <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-sunken">
            <input
              type="checkbox"
              checked={allSelected}
              onChange={() => onChange(allSelected ? [] : teams.map((team) => team.id))}
              className="h-4 w-4 accent-[var(--primary)]"
            />
            <span className="font-medium">Toutes les équipes</span>
          </label>
          <div className="my-1 border-t border-line" />
          {teams.map((team) => (
            <label
              key={team.id}
              className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-sunken"
            >
              <input
                type="checkbox"
                checked={selectedIds.includes(team.id)}
                onChange={() => toggle(team.id)}
                className="h-4 w-4 accent-[var(--primary)]"
              />
              <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: team.color }} aria-hidden />
              <span className="truncate">{team.name}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

export function TeamEventManager({
  teams,
  eventTypes,
  reminderOptions,
  events,
  defaultDate,
  preferredTeamId = null,
}: {
  teams: TeamEventManagerTeam[];
  eventTypes: TeamEventManagerType[];
  reminderOptions: TeamEventManagerReminder[];
  events: TeamEventManagerEvent[];
  defaultDate: string;
  preferredTeamId?: string | null;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [form, setForm] = useState<EventForm>(() =>
    newForm(teams, eventTypes, defaultDate, preferredTeamId));
  const [feedback, setFeedback] = useState<{
    tone: 'success' | 'error';
    message: string;
  } | null>(null);
  const [isPending, startTransition] = useTransition();

  const teamById = useMemo(
    () => new Map(teams.map((team) => [team.id, team])),
    [teams],
  );
  const typeById = useMemo(
    () => new Map(eventTypes.map((eventType) => [eventType.id, eventType])),
    [eventTypes],
  );
  const editingEvent = editingId
    ? events.find((event) => event.id === editingId) ?? null
    : null;

  function resetForm(nextDate = defaultDate) {
    setEditingId(null);
    setConfirmDeleteId(null);
    setFeedback(null);
    setForm(newForm(teams, eventTypes, nextDate, preferredTeamId));
  }

  function close() {
    setOpen(false);
    resetForm();
  }

  function update<K extends keyof EventForm>(key: K, value: EventForm[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function choosePart(part: DayPart) {
    setForm((current) => ({
      ...current,
      startPart: part,
      endPart: part,
    }));
  }

  function chooseStartDate(startDate: string) {
    setForm((current) => {
      const endDate = current.endDate < startDate ? startDate : current.endDate;
      if (startDate === endDate) {
        const part = current.startPart === current.endPart
          ? current.startPart
          : 'FULL';
        return { ...current, startDate, endDate, startPart: part, endPart: part };
      }
      return {
        ...current,
        startDate,
        endDate,
        startPart: current.startPart === 'MORNING' ? 'FULL' : current.startPart,
        endPart: current.endPart === 'AFTERNOON' ? 'FULL' : current.endPart,
      };
    });
  }

  function chooseEndDate(endDate: string) {
    setForm((current) => {
      if (current.startDate === endDate) {
        const part = current.startPart === current.endPart
          ? current.startPart
          : 'FULL';
        return { ...current, endDate, startPart: part, endPart: part };
      }
      return {
        ...current,
        endDate,
        startPart: current.startPart === 'MORNING' ? 'FULL' : current.startPart,
        endPart: current.endPart === 'AFTERNOON' ? 'FULL' : current.endPart,
      };
    });
  }

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFeedback(null);
    if (!editingId && form.teamIds.length === 0) {
      setFeedback({ tone: 'error', message: 'Sélectionnez au moins une équipe.' });
      return;
    }
    startTransition(async () => {
      const baseInput = {
        eventTypeId: form.eventTypeId,
        reminderOptionId: form.reminderOptionId || null,
        title: form.title,
        description: form.description || null,
        startDate: form.startDate,
        endDate: form.endDate,
        startPart: form.startPart,
        endPart: form.endPart,
        recurrence: form.recurrence,
        recurrenceInterval: form.recurrence === 'NONE'
          ? 1
          : form.recurrenceInterval,
        recurrenceUntil: form.recurrence === 'NONE'
          ? null
          : form.recurrenceUntil || null,
      };
      if (editingId) {
        // Édition : un événement appartient à une seule équipe.
        const result = await updateCalendarEventAction(editingId, {
          ...baseInput,
          teamId: form.teamId,
        });
        if (!result.ok) {
          setFeedback({ tone: 'error', message: result.error });
          return;
        }
        setFeedback({ tone: 'success', message: result.message });
        setEditingId(null);
        setConfirmDeleteId(null);
        setForm(newForm(teams, eventTypes, form.startDate, form.teamId));
        router.refresh();
        return;
      }
      // Création : un événement par équipe sélectionnée (chaque création est
      // validée côté serveur : permissions, type actif, doublons).
      const teamIds = form.teamIds.length > 0 ? form.teamIds : [form.teamId];
      const results = await Promise.all(teamIds.map((teamId) =>
        createCalendarEventAction({ ...baseInput, teamId })));
      const failures = results.filter((result) => !result.ok);
      if (failures.length > 0) {
        setFeedback({
          tone: 'error',
          message: failures.length === teamIds.length
            ? failures[0].error
            : `${failures.length} équipe(s) sur ${teamIds.length} : ${failures[0].error}`,
        });
        router.refresh();
        return;
      }
      setFeedback({
        tone: 'success',
        message: teamIds.length > 1
          ? `Événement créé pour ${teamIds.length} équipes.`
          : 'Événement d’équipe créé.',
      });
      setEditingId(null);
      setConfirmDeleteId(null);
      setForm(newForm(teams, eventTypes, form.startDate, form.teamId));
      router.refresh();
    });
  }

  function startEdit(event: TeamEventManagerEvent) {
    setEditingId(event.id);
    setConfirmDeleteId(null);
    setFeedback(null);
    setForm(formFromEvent(event));
  }

  function deleteEvent(eventId: string) {
    setFeedback(null);
    startTransition(async () => {
      const result = await deleteCalendarEventAction(eventId);
      if (!result.ok) {
        setFeedback({ tone: 'error', message: result.error });
        return;
      }
      setEditingId(null);
      setConfirmDeleteId(null);
      setForm(newForm(teams, eventTypes, defaultDate, preferredTeamId));
      setFeedback({ tone: 'success', message: result.message });
      router.refresh();
    });
  }

  if (teams.length === 0) return null;

  return (
    <>
      <Button
        type="button"
        size="sm"
        onClick={() => {
          resetForm(defaultDate);
          setOpen(true);
        }}
        className="w-full whitespace-nowrap sm:w-auto"
      >
        <CalendarPlus className="h-4 w-4" aria-hidden />
        <span className="sm:hidden">Événement</span>
        <span className="hidden sm:inline">Moment d’équipe</span>
      </Button>

      <Modal
        open={open}
        onClose={close}
        label={editingEvent ? `Modifier ${editingEvent.title}` : 'Gérer les moments d’équipe'}
      >
        <div className="space-y-5">
          <header className="flex items-start justify-between gap-4">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-primary-ink">
                Calendrier partagé
              </p>
              <h2 className="mt-0.5 text-xl font-semibold">
                {editingEvent ? 'Modifier le moment' : 'Nouveau moment d’équipe'}
              </h2>
              <p className="mt-1 text-sm text-muted">
                Toute l’équipe le verra dans son calendrier.
              </p>
            </div>
            <button
              type="button"
              onClick={close}
              className="press inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-muted hover:bg-sunken hover:text-fg"
              aria-label="Fermer"
            >
              <X className="h-5 w-5" aria-hidden />
            </button>
          </header>

          {feedback && (
            <p
              role="status"
              aria-live="polite"
              className={cn(
                'rounded-control border px-3 py-2 text-sm font-medium',
                feedback.tone === 'success'
                  ? 'border-success/25 bg-success-soft text-success'
                  : 'border-danger/25 bg-danger-soft text-danger',
              )}
            >
              {feedback.message}
            </p>
          )}

          {!eventTypes.some((eventType) => eventType.active) ? (
            <div className="rounded-control border border-warning/25 bg-warning-soft p-4">
              <p className="font-semibold text-warning">Aucun type d’événement actif</p>
              <p className="mt-1 text-sm text-muted">
                Un administrateur doit d’abord configurer les types proposés à l’équipe.
              </p>
            </div>
          ) : (
            <form onSubmit={submit} className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="grid gap-1 text-sm font-medium">
                  Équipe{form.teamIds.length > 1 ? 's' : ''}
                  {editingId ? (
                    <select
                      required
                      value={form.teamId}
                      onChange={(event) => update('teamId', event.target.value)}
                      className="h-10 w-full rounded-control border border-line bg-raised px-3 text-sm"
                    >
                      {teams.map((team) => (
                        <option key={team.id} value={team.id}>{team.name}</option>
                      ))}
                    </select>
                  ) : (
                    <TeamMultiSelect
                      teams={teams}
                      selectedIds={form.teamIds}
                      onChange={(ids) => setForm((current) => ({
                        ...current,
                        teamIds: ids,
                        teamId: ids[0] ?? current.teamId,
                      }))}
                    />
                  )}
                  {!editingId && form.teamIds.length === 0 && (
                    <span className="text-xs text-danger">Sélectionnez au moins une équipe.</span>
                  )}
                </div>
                <label className="grid gap-1 text-sm font-medium">
                  Type
                  <select
                    required
                    value={form.eventTypeId}
                    onChange={(event) => update('eventTypeId', event.target.value)}
                    className="h-10 w-full rounded-control border border-line bg-raised px-3 text-sm"
                  >
                    {eventTypes.map((eventType) => (
                      <option
                        key={eventType.id}
                        value={eventType.id}
                        disabled={!eventType.active && eventType.id !== form.eventTypeId}
                      >
                        {eventType.emoji} {eventType.label}{eventType.active ? '' : ' (inactif)'}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label className="grid gap-1 text-sm font-medium">
                Titre
                <input
                  required
                  maxLength={120}
                  value={form.title}
                  onChange={(event) => update('title', event.target.value)}
                  placeholder="Ex. Déjeuner de l’équipe"
                  className="h-10 w-full rounded-control border border-line bg-raised px-3 text-sm"
                />
              </label>

              <div className="grid grid-cols-2 gap-3">
                <label className="grid gap-1 text-sm font-medium">
                  Début
                  <input
                    required
                    type="date"
                    value={form.startDate}
                    onChange={(event) => chooseStartDate(event.target.value)}
                    className="h-10 min-w-0 w-full rounded-control border border-line bg-raised px-2 text-sm"
                  />
                </label>
                <label className="grid gap-1 text-sm font-medium">
                  Fin
                  <input
                    required
                    type="date"
                    min={form.startDate}
                    value={form.endDate}
                    onChange={(event) => chooseEndDate(event.target.value)}
                    className="h-10 min-w-0 w-full rounded-control border border-line bg-raised px-2 text-sm"
                  />
                </label>
              </div>

              {form.startDate === form.endDate ? (
                <fieldset>
                  <legend className="text-sm font-medium">Moment</legend>
                  <div className="mt-1 grid grid-cols-3 gap-1 rounded-control bg-sunken p-1">
                    {PART_OPTIONS.map((option) => {
                      const selected = form.startPart === option.value
                        && form.endPart === option.value;
                      return (
                        <button
                          key={option.value}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => choosePart(option.value)}
                          className={cn(
                            'press min-h-9 rounded-md px-2 text-xs font-semibold sm:text-sm',
                            selected
                              ? 'bg-raised text-primary-ink shadow-card'
                              : 'text-muted hover:text-fg',
                          )}
                        >
                          {option.label}
                        </button>
                      );
                    })}
                  </div>
                </fieldset>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="grid gap-1 text-sm font-medium">
                    Premier jour
                    <select
                      value={form.startPart}
                      onChange={(event) => update('startPart', event.target.value as DayPart)}
                      className="h-10 rounded-control border border-line bg-raised px-3 text-sm"
                    >
                      {RANGE_START_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="grid gap-1 text-sm font-medium">
                    Dernier jour
                    <select
                      value={form.endPart}
                      onChange={(event) => update('endPart', event.target.value as DayPart)}
                      className="h-10 rounded-control border border-line bg-raised px-3 text-sm"
                    >
                      {RANGE_END_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                      ))}
                    </select>
                  </label>
                </div>
              )}

              <details
                className="group rounded-control border border-line bg-sunken/30"
                open={form.recurrence !== 'NONE' || !!form.description || !!form.reminderOptionId}
              >
                <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 text-sm font-semibold">
                  <ChevronDown className="h-4 w-4 text-muted transition-transform group-open:rotate-180" aria-hidden />
                  Options avancées
                  {(form.recurrence !== 'NONE' || form.reminderOptionId) && (
                    <span className="ml-auto rounded-full bg-primary-soft px-2 py-0.5 text-xs text-primary-ink">
                      actives
                    </span>
                  )}
                </summary>
                <div className="space-y-4 border-t border-line p-3">
                  <label className="grid gap-1 text-sm font-medium">
                    Description <span className="sr-only">(facultative)</span>
                    <textarea
                      maxLength={2_000}
                      rows={3}
                      value={form.description}
                      onChange={(event) => update('description', event.target.value)}
                      placeholder="Quelques détails utiles (facultatif)"
                      className="w-full resize-y rounded-control border border-line bg-raised px-3 py-2 text-sm"
                    />
                  </label>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="grid gap-1 text-sm font-medium">
                      <span className="inline-flex items-center gap-1.5">
                        <Repeat2 className="h-4 w-4 text-primary-ink" aria-hidden />
                        Fréquence
                      </span>
                      <select
                        value={form.recurrence}
                        onChange={(event) =>
                          update('recurrence', event.target.value as TeamEventRecurrence)}
                        className="h-10 w-full rounded-control border border-line bg-raised px-3 text-sm"
                      >
                        {(Object.entries(TEAM_EVENT_RECURRENCE_LABELS) as Array<
                          [TeamEventRecurrence, string]
                        >).map(([value, label]) => (
                          <option key={value} value={value}>{label}</option>
                        ))}
                      </select>
                    </label>
                    <label className="grid gap-1 text-sm font-medium">
                      <span className="inline-flex items-center gap-1.5">
                        <Bell className="h-4 w-4 text-primary-ink" aria-hidden />
                        Rappel
                      </span>
                      <select
                        value={form.reminderOptionId}
                        onChange={(event) => update('reminderOptionId', event.target.value)}
                        className="h-10 w-full rounded-control border border-line bg-raised px-3 text-sm"
                      >
                        <option value="">Aucun rappel</option>
                        {reminderOptions.map((option) => (
                          <option
                            key={option.id}
                            value={option.id}
                            disabled={!option.active && option.id !== form.reminderOptionId}
                          >
                            {option.label}{option.active ? '' : ' (inactif)'}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {form.recurrence !== 'NONE' && (
                    <div className="grid grid-cols-2 gap-3">
                      <label className="grid gap-1 text-sm font-medium">
                        Toutes les
                        <span className="flex h-10 items-center rounded-control border border-line bg-raised">
                          <input
                            required
                            type="number"
                            min={1}
                            max={12}
                            value={form.recurrenceInterval}
                            onChange={(event) =>
                              update('recurrenceInterval', Number(event.target.value))}
                            className="min-w-0 flex-1 bg-transparent px-3 text-sm outline-none"
                          />
                          <span className="pr-3 text-xs text-muted">
                            {form.recurrence === 'WEEKLY'
                              ? 'sem.'
                              : form.recurrence === 'MONTHLY' ? 'mois' : 'an(s)'}
                          </span>
                        </span>
                      </label>
                      <label className="grid gap-1 text-sm font-medium">
                        Jusqu’au <span className="sr-only">(facultatif)</span>
                        <input
                          type="date"
                          min={form.startDate}
                          value={form.recurrenceUntil}
                          onChange={(event) => update('recurrenceUntil', event.target.value)}
                          className="h-10 min-w-0 w-full rounded-control border border-line bg-raised px-2 text-sm"
                        />
                      </label>
                    </div>
                  )}
                </div>
              </details>

              <div className="flex flex-col-reverse gap-2 border-t border-line pt-4 sm:flex-row sm:justify-end">
                {editingEvent && (
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => resetForm(editingEvent.startDate)}
                    disabled={isPending}
                  >
                    Annuler la modification
                  </Button>
                )}
                <Button type="submit" loading={isPending}>
                  {editingEvent ? (
                    <><Pencil className="h-4 w-4" aria-hidden /> Enregistrer</>
                  ) : (
                    <><Plus className="h-4 w-4" aria-hidden /> Ajouter au calendrier</>
                  )}
                </Button>
              </div>
            </form>
          )}

          {events.length > 0 && (
            <section aria-labelledby="managed-events-title" className="space-y-2 border-t border-line pt-5">
              <div className="flex items-baseline justify-between gap-3">
                <h3 id="managed-events-title" className="text-sm font-semibold">
                  Événements de la période
                </h3>
                <span className="text-xs text-muted">
                  {events.length} série{events.length > 1 ? 's' : ''}
                </span>
              </div>
              <div className="max-h-56 space-y-2 overflow-y-auto pr-1">
                {events.map((event) => {
                  const eventType = typeById.get(event.eventTypeId);
                  const eventTeam = teamById.get(event.teamId);
                  const confirming = confirmDeleteId === event.id;
                  return (
                    <article
                      key={event.id}
                      className={cn(
                        'rounded-control border p-3',
                        editingId === event.id
                          ? 'border-primary/40 bg-primary-soft/30'
                          : 'border-line bg-raised',
                      )}
                    >
                      <div className="flex items-start gap-2.5">
                        <span
                          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-lg"
                          style={{
                            backgroundColor: eventType
                              ? `color-mix(in srgb, ${eventType.color} 20%, var(--bg-sunken))`
                              : 'var(--bg-sunken)',
                          }}
                          aria-hidden
                        >
                          {eventType?.emoji ?? '📌'}
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-semibold">{event.title}</p>
                          <p className="mt-0.5 truncate text-xs text-muted">
                            {eventTeam?.name ?? 'Activité'}
                            {' · '}
                            {civilDateLabel(event.startDate)}
                            {event.endDate !== event.startDate
                              ? ` → ${civilDateLabel(event.endDate)}`
                              : ''}
                            {' · '}
                            {compactRecurrenceLabel(event)}
                          </p>
                        </div>
                        <div className="flex shrink-0 gap-1">
                          <button
                            type="button"
                            onClick={() => startEdit(event)}
                            disabled={isPending}
                            className="press inline-flex h-8 w-8 items-center justify-center rounded-full text-muted hover:bg-sunken hover:text-fg disabled:opacity-50"
                            aria-label={`Modifier ${event.title}`}
                          >
                            <Pencil className="h-4 w-4" aria-hidden />
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(confirming ? null : event.id)}
                            disabled={isPending}
                            className="press inline-flex h-8 w-8 items-center justify-center rounded-full text-muted hover:bg-danger-soft hover:text-danger disabled:opacity-50"
                            aria-label={`Supprimer ${event.title}`}
                            aria-expanded={confirming}
                          >
                            <Trash2 className="h-4 w-4" aria-hidden />
                          </button>
                        </div>
                      </div>
                      {confirming && (
                        <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
                          <span className="mr-auto text-xs font-medium text-danger">
                            Supprimer toute la série ?
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => setConfirmDeleteId(null)}
                            disabled={isPending}
                          >
                            Conserver
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="danger"
                            onClick={() => deleteEvent(event.id)}
                            loading={isPending}
                          >
                            Supprimer
                          </Button>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </Modal>
    </>
  );
}
