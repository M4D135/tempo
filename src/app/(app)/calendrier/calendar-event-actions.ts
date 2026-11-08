'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import {
  requireAnyPermission,
  requirePermission,
} from '@/server/acl/engine';
import {
  TEAM_EVENT_RECURRENCES,
} from '@/server/domain/team-events';
import { DomainError } from '@/server/services/errors';
import {
  createTeamEvent,
  createTeamEventReminderOption,
  createTeamEventType,
  deleteTeamEventReminderOption,
  deleteTeamEventType,
  deleteTeamEvent,
  updateTeamEventReminderOption,
  updateTeamEventType,
  updateTeamEvent,
} from '@/server/services/team-events';

export type AdminResult =
  | { ok: true; message: string }
  | { ok: false; error: string };

const calendarEventSchema = z.object({
  teamId: z.string().trim().min(1, 'Activité requise.'),
  eventTypeId: z.string().trim().min(1, 'Type requis.'),
  reminderOptionId: z.preprocess(
    (value) => value === '' || value === undefined ? null : value,
    z.string().nullable(),
  ),
  title: z.string().trim().min(1, 'Titre requis.').max(120),
  description: z.string().trim().max(2_000).nullable().optional(),
  startDate: z.string(),
  endDate: z.string(),
  startPart: z.enum(['FULL', 'MORNING', 'AFTERNOON']),
  endPart: z.enum(['FULL', 'MORNING', 'AFTERNOON']),
  recurrence: z.enum(TEAM_EVENT_RECURRENCES),
  recurrenceInterval: z.coerce.number().int().min(1).max(12),
  recurrenceUntil: z.preprocess(
    (value) => value === '' || value === undefined ? null : value,
    z.string().nullable(),
  ),
});

const eventTypeSchema = z.object({
  label: z.string().trim().min(1).max(80),
  emoji: z.string().trim().min(1).max(16),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  active: z.boolean(),
  sortOrder: z.coerce.number().int().min(0).max(10_000),
});

const reminderOptionSchema = z.object({
  daysBefore: z.coerce.number().int().min(0).max(366),
  label: z.string().trim().min(1).max(80),
  active: z.boolean(),
  sortOrder: z.coerce.number().int().min(0).max(10_000),
});

export type CalendarEventActionInput = z.input<typeof calendarEventSchema>;

const EVENT_MANAGEMENT_PERMISSIONS = [
  'calendar.event.manage.all',
  'calendar.event.manage.team',
] as const;

function failed(error: unknown): AdminResult {
  if (error instanceof DomainError) {
    return { ok: false, error: error.message };
  }
  if (error && typeof error === 'object' && 'code' in error) {
    if ((error as { code: string }).code === 'P2002') {
      return { ok: false, error: 'Cette valeur existe déjà.' };
    }
  }
  throw error;
}

export async function createCalendarEventAction(
  input: CalendarEventActionInput,
): Promise<AdminResult> {
  const actor = await requireAnyPermission(EVENT_MANAGEMENT_PERMISSIONS);
  const parsed = calendarEventSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? 'Événement invalide.',
    };
  }
  try {
    await createTeamEvent(actor, parsed.data);
    revalidatePath('/calendrier');
    return { ok: true, message: 'Événement d’équipe créé.' };
  } catch (error) {
    return failed(error);
  }
}

export async function updateCalendarEventAction(
  eventId: string,
  input: CalendarEventActionInput,
): Promise<AdminResult> {
  const actor = await requireAnyPermission(EVENT_MANAGEMENT_PERMISSIONS);
  const parsed = calendarEventSchema.safeParse(input);
  if (!eventId || !parsed.success) {
    return {
      ok: false,
      error: parsed.success
        ? 'Événement introuvable.'
        : parsed.error.issues[0]?.message ?? 'Événement invalide.',
    };
  }
  try {
    await updateTeamEvent(actor, eventId, parsed.data);
    revalidatePath('/calendrier');
    return { ok: true, message: 'Événement d’équipe mis à jour.' };
  } catch (error) {
    return failed(error);
  }
}

export async function deleteCalendarEventAction(
  eventId: string,
): Promise<AdminResult> {
  const actor = await requireAnyPermission(EVENT_MANAGEMENT_PERMISSIONS);
  if (!eventId) return { ok: false, error: 'Événement introuvable.' };
  try {
    await deleteTeamEvent(actor, eventId);
    revalidatePath('/calendrier');
    return { ok: true, message: 'Événement d’équipe supprimé.' };
  } catch (error) {
    return failed(error);
  }
}

export async function createCalendarEventTypeAction(
  input: z.input<typeof eventTypeSchema>,
): Promise<AdminResult> {
  const actor = await requirePermission('calendar.event.config');
  const parsed = eventTypeSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Type invalide.' };
  }
  try {
    await createTeamEventType(actor, parsed.data);
    revalidatePath('/calendrier');
    revalidatePath('/admin/evenements');
    return { ok: true, message: 'Type d’événement créé.' };
  } catch (error) {
    return failed(error);
  }
}

export async function updateCalendarEventTypeAction(
  typeId: string,
  input: z.input<typeof eventTypeSchema>,
): Promise<AdminResult> {
  const actor = await requirePermission('calendar.event.config');
  const parsed = eventTypeSchema.safeParse(input);
  if (!typeId || !parsed.success) {
    return { ok: false, error: parsed.success ? 'Type introuvable.' : parsed.error.issues[0]?.message ?? 'Type invalide.' };
  }
  try {
    await updateTeamEventType(actor, typeId, parsed.data);
    revalidatePath('/calendrier');
    revalidatePath('/admin/evenements');
    return { ok: true, message: 'Type d’événement mis à jour.' };
  } catch (error) {
    return failed(error);
  }
}

export async function deleteCalendarEventTypeAction(
  typeId: string,
): Promise<AdminResult> {
  const actor = await requirePermission('calendar.event.config');
  if (!typeId) return { ok: false, error: 'Type introuvable.' };
  try {
    await deleteTeamEventType(actor, typeId);
    revalidatePath('/calendrier');
    revalidatePath('/admin/evenements');
    return { ok: true, message: 'Type d’événement supprimé.' };
  } catch (error) {
    return failed(error);
  }
}

export async function createCalendarEventReminderOptionAction(
  input: z.input<typeof reminderOptionSchema>,
): Promise<AdminResult> {
  const actor = await requirePermission('calendar.event.config');
  const parsed = reminderOptionSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Rappel invalide.' };
  }
  try {
    await createTeamEventReminderOption(actor, parsed.data);
    revalidatePath('/calendrier');
    revalidatePath('/admin/evenements');
    return { ok: true, message: 'Option de rappel créée.' };
  } catch (error) {
    return failed(error);
  }
}

export async function updateCalendarEventReminderOptionAction(
  optionId: string,
  input: z.input<typeof reminderOptionSchema>,
): Promise<AdminResult> {
  const actor = await requirePermission('calendar.event.config');
  const parsed = reminderOptionSchema.safeParse(input);
  if (!optionId || !parsed.success) {
    return { ok: false, error: parsed.success ? 'Rappel introuvable.' : parsed.error.issues[0]?.message ?? 'Rappel invalide.' };
  }
  try {
    await updateTeamEventReminderOption(actor, optionId, parsed.data);
    revalidatePath('/calendrier');
    revalidatePath('/admin/evenements');
    return { ok: true, message: 'Option de rappel mise à jour.' };
  } catch (error) {
    return failed(error);
  }
}

export async function deleteCalendarEventReminderOptionAction(
  optionId: string,
): Promise<AdminResult> {
  const actor = await requirePermission('calendar.event.config');
  if (!optionId) return { ok: false, error: 'Rappel introuvable.' };
  try {
    await deleteTeamEventReminderOption(actor, optionId);
    revalidatePath('/calendrier');
    revalidatePath('/admin/evenements');
    return { ok: true, message: 'Option de rappel supprimée.' };
  } catch (error) {
    return failed(error);
  }
}
