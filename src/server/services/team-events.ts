import { requireFeatureEnabled, getFeatureStates } from './feature-configuration';
import type {
  Prisma,
  TeamEvent,
  TeamEventReminderOption,
  TeamEventType,
} from '@/generated/prisma/client';
import type { CalendarScope } from '@/lib/calendar-scope';
import { assertISODate, todayISO } from '@/lib/dates';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import type { SessionUser } from '@/server/auth';
import {
  generateTeamEventOccurrences,
  normalizeTeamEventInput,
  normalizeTeamEventReminderOptionInput,
  normalizeTeamEventTypeInput,
  TeamEventValidationError,
  type TeamEventInput,
  type TeamEventOccurrence,
  type TeamEventReminderOptionInput,
  type TeamEventTypeInput,
} from '@/server/domain/team-events';
import { db } from '@/server/db';
import { audit } from '@/server/services/audit';
import {
  conflict,
  DomainError,
  forbidden,
  notFound,
} from '@/server/services/errors';
import { membershipOverlapsPeriodWhere } from '@/server/services/team-scope';

type TeamEventActor = Pick<
  SessionUser,
  'id' | 'organizationId' | 'primaryTeamId'
>;

type Tx = Prisma.TransactionClient;

export interface TeamEventWindow {
  start: string;
  end: string;
}

export interface TeamEventWithOccurrence {
  event: TeamEvent;
  occurrence: TeamEventOccurrence;
}

function domainInput(input: TeamEventInput) {
  try {
    return normalizeTeamEventInput(input);
  } catch (error) {
    if (error instanceof TeamEventValidationError) {
      throw new DomainError(error.code, error.message);
    }
    throw error;
  }
}

function eventTypeInput(input: TeamEventTypeInput) {
  try {
    return normalizeTeamEventTypeInput(input);
  } catch (error) {
    if (error instanceof TeamEventValidationError) {
      throw new DomainError(error.code, error.message);
    }
    throw error;
  }
}

function reminderOptionInput(input: TeamEventReminderOptionInput) {
  try {
    return normalizeTeamEventReminderOptionInput(input);
  } catch (error) {
    if (error instanceof TeamEventValidationError) {
      throw new DomainError(error.code, error.message);
    }
    throw error;
  }
}

function validatedWindow(window: TeamEventWindow): TeamEventWindow {
  try {
    assertISODate(window.start);
    assertISODate(window.end);
  } catch {
    throw new DomainError(
      'invalid_event_window',
      'La fenêtre du calendrier est invalide.',
    );
  }
  if (window.end < window.start) {
    throw new DomainError(
      'invalid_event_window',
      'La fenêtre du calendrier est inversée.',
    );
  }
  return window;
}

async function requireActiveActorPermission(
  actor: TeamEventActor,
  permission:
    | 'calendar.event.manage.team'
    | 'calendar.event.config'
    | 'calendar.view.team'
    | 'calendar.view.all',
): Promise<ReadonlySet<string>> {
  const [activeActor, permissions] = await Promise.all([
    db.user.findFirst({
      where: {
        id: actor.id,
        organizationId: actor.organizationId,
        status: 'ACTIVE',
      },
      select: { id: true },
    }),
    getFreshEffectivePermissions(actor.id),
  ]);
  if (!activeActor || !permissions?.has(permission)) {
    throw forbidden('Vous n’avez pas accès aux événements de cette activité.');
  }
  return permissions;
}

async function requireEventManagement(
  actor: TeamEventActor,
): Promise<{ manageAll: boolean }> {
  const [activeActor, permissions] = await Promise.all([
    db.user.findFirst({
      where: {
        id: actor.id,
        organizationId: actor.organizationId,
        status: 'ACTIVE',
      },
      select: { id: true },
    }),
    getFreshEffectivePermissions(actor.id),
  ]);
  const manageAll = permissions?.has('calendar.event.manage.all') ?? false;
  if (
    !activeActor
    || (!manageAll && !permissions?.has('calendar.event.manage.team'))
  ) {
    throw forbidden('Vous ne pouvez pas gérer les événements d’équipe.');
  }
  return { manageAll };
}

async function requireEventConfiguration(
  tx: Tx,
  actor: TeamEventActor,
  input: { eventTypeId: string; reminderOptionId: string | null },
) {
  const [eventType, reminderOption] = await Promise.all([
    tx.teamEventType.findFirst({
      where: {
        id: input.eventTypeId,
        organizationId: actor.organizationId,
        active: true,
      },
      select: { id: true },
    }),
    input.reminderOptionId
      ? tx.teamEventReminderOption.findFirst({
          where: {
            id: input.reminderOptionId,
            organizationId: actor.organizationId,
            active: true,
          },
          select: { id: true },
        })
      : Promise.resolve(null),
  ]);
  if (!eventType) {
    throw new DomainError(
      'invalid_event_type',
      'Le type d’événement est inactif ou n’appartient pas à votre organisation.',
    );
  }
  if (input.reminderOptionId && !reminderOption) {
    throw new DomainError(
      'invalid_event_reminder',
      'Le rappel est inactif ou n’appartient pas à votre organisation.',
    );
  }
  return {
    eventTypeId: eventType.id,
    reminderOptionId: reminderOption?.id ?? null,
  };
}

async function requireManageableTeam(
  tx: Tx,
  actor: TeamEventActor,
  teamId: string,
  manageAll: boolean,
) {
  const team = await tx.team.findFirst({
    where: {
      id: teamId,
      organizationId: actor.organizationId,
      active: true,
      ...(!manageAll
        ? {
            OR: [
              { managerId: actor.id },
              {
                ruleEditors: {
                  some: {
                    userId: actor.id,
                    role: { in: ['OWNER', 'DEPUTY'] },
                  },
                },
              },
            ],
          }
        : {}),
    },
    select: { id: true, name: true },
  });
  if (!team) {
    // Une équipe étrangère, inactive ou simplement hors périmètre produit la
    // même réponse pour ne pas créer d'oracle inter-tenant.
    throw forbidden('Cette activité ne vous est pas assignée.');
  }
  return team;
}

function expandEvents(
  events: readonly TeamEvent[],
  window: TeamEventWindow,
): TeamEventWithOccurrence[] {
  const expanded = events.flatMap((event) => {
    try {
      return generateTeamEventOccurrences(event, window).map((occurrence) => ({
        event,
        occurrence,
      }));
    } catch (error) {
      if (error instanceof TeamEventValidationError) {
        // Une ancienne ligne invalide ne doit jamais rendre le calendrier
        // entier indisponible. Les mutations, elles, restent strictement refusées.
        return [];
      }
      throw error;
    }
  });
  return expanded.sort((a, b) => (
    a.occurrence.startDate.localeCompare(b.occurrence.startDate)
    || a.occurrence.startPart.localeCompare(b.occurrence.startPart)
    || a.event.title.localeCompare(b.event.title, 'fr')
  ));
}

export async function createTeamEvent(
  actor: TeamEventActor,
  input: TeamEventInput,
): Promise<TeamEvent> {
  const data = domainInput(input);
  const { manageAll } = await requireEventManagement(actor);

  return db.$transaction(async (tx) => {
    await requireFeatureEnabled(tx, actor.organizationId, 'team_events', { teamId: data.teamId });
    const team = await requireManageableTeam(tx, actor, data.teamId, manageAll);
    const configuration = await requireEventConfiguration(tx, actor, data);
    const event = await tx.teamEvent.create({
      data: {
        organizationId: actor.organizationId,
        teamId: team.id,
        createdById: actor.id,
        eventTypeId: configuration.eventTypeId,
        reminderOptionId: configuration.reminderOptionId,
        title: data.title,
        description: data.description,
        startDate: data.startDate,
        endDate: data.endDate,
        startPart: data.startPart,
        endPart: data.endPart,
        recurrence: data.recurrence,
        recurrenceInterval: data.recurrenceInterval,
        recurrenceUntil: data.recurrenceUntil,
      },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'team_event.create',
      subjectType: 'team_event',
      subjectId: event.id,
      data: {
        teamId: team.id,
        eventTypeId: event.eventTypeId,
        reminderOptionId: event.reminderOptionId,
        startDate: event.startDate,
        endDate: event.endDate,
        recurrence: event.recurrence,
      },
    }, tx);
    return event;
  });
}

export async function updateTeamEvent(
  actor: TeamEventActor,
  eventId: string,
  input: TeamEventInput,
): Promise<TeamEvent> {
  const data = domainInput(input);
  const { manageAll } = await requireEventManagement(actor);

  return db.$transaction(async (tx) => {
    await requireFeatureEnabled(tx, actor.organizationId, 'team_events', { teamId: data.teamId });
    const existing = await tx.teamEvent.findFirst({
      where: {
        id: eventId,
        organizationId: actor.organizationId,
      },
    });
    if (!existing) throw notFound('Événement');
    await requireFeatureEnabled(tx, actor.organizationId, 'team_events', { teamId: existing.teamId });
    await requireManageableTeam(tx, actor, existing.teamId, manageAll);
    const targetTeam = existing.teamId === data.teamId
      ? { id: existing.teamId }
      : await requireManageableTeam(tx, actor, data.teamId, manageAll);
    const configuration = await requireEventConfiguration(tx, actor, data);

    const event = await tx.teamEvent.update({
      where: { id: existing.id },
      data: {
        teamId: targetTeam.id,
        eventTypeId: configuration.eventTypeId,
        reminderOptionId: configuration.reminderOptionId,
        title: data.title,
        description: data.description,
        startDate: data.startDate,
        endDate: data.endDate,
        startPart: data.startPart,
        endPart: data.endPart,
        recurrence: data.recurrence,
        recurrenceInterval: data.recurrenceInterval,
        recurrenceUntil: data.recurrenceUntil,
      },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'team_event.update',
      subjectType: 'team_event',
      subjectId: event.id,
      data: {
        before: {
          teamId: existing.teamId,
          eventTypeId: existing.eventTypeId,
          reminderOptionId: existing.reminderOptionId,
          startDate: existing.startDate,
          endDate: existing.endDate,
          recurrence: existing.recurrence,
        },
        after: {
          teamId: event.teamId,
          eventTypeId: event.eventTypeId,
          reminderOptionId: event.reminderOptionId,
          startDate: event.startDate,
          endDate: event.endDate,
          recurrence: event.recurrence,
        },
      },
    }, tx);
    return event;
  });
}

export async function deleteTeamEvent(
  actor: TeamEventActor,
  eventId: string,
): Promise<void> {
  const { manageAll } = await requireEventManagement(actor);

  await db.$transaction(async (tx) => {
    const existing = await tx.teamEvent.findFirst({
      where: {
        id: eventId,
        organizationId: actor.organizationId,
      },
    });
    if (!existing) throw notFound('Événement');
    await requireManageableTeam(tx, actor, existing.teamId, manageAll);
    await tx.teamEvent.delete({ where: { id: existing.id } });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'team_event.delete',
      subjectType: 'team_event',
      subjectId: existing.id,
      data: {
        teamId: existing.teamId,
        eventTypeId: existing.eventTypeId,
        reminderOptionId: existing.reminderOptionId,
        startDate: existing.startDate,
        endDate: existing.endDate,
      },
    }, tx);
  });
}

export async function listManagedTeamEvents(
  actor: TeamEventActor,
  input: TeamEventWindow & { teamId?: string | null },
): Promise<TeamEventWithOccurrence[]> {
  const window = validatedWindow(input);
  const { manageAll } = await requireEventManagement(actor);
  const events = await db.teamEvent.findMany({
    where: {
      organizationId: actor.organizationId,
      startDate: { lte: window.end },
      team: {
        active: true,
        ...(input.teamId ? { id: input.teamId } : {}),
        ...(!manageAll
          ? {
              OR: [
                { managerId: actor.id },
                {
                  ruleEditors: {
                    some: {
                      userId: actor.id,
                      role: { in: ['OWNER', 'DEPUTY'] },
                    },
                  },
                },
              ],
            }
          : {}),
      },
    },
    orderBy: [{ startDate: 'asc' }, { title: 'asc' }],
  });
  return expandEvents(events, window);
}

/**
 * Lecture pour le calendrier. Les teamIds viennent de la sélection déjà
 * autorisée par la page, puis sont de nouveau intersectés avec le périmètre
 * ACL de l'acteur afin qu'un appel serveur mal câblé ne puisse pas l'élargir.
 */
export async function listVisibleTeamEventOccurrences(
  actor: TeamEventActor,
  input: TeamEventWindow & { teamIds: readonly string[] },
): Promise<TeamEventWithOccurrence[]> {
  const window = validatedWindow(input);
  const requestedTeamIds = [...new Set(input.teamIds.filter(Boolean))];
  if (requestedTeamIds.length === 0) return [];

  const permissions = await getFreshEffectivePermissions(actor.id);
  const activeActor = await db.user.findFirst({
    where: {
      id: actor.id,
      organizationId: actor.organizationId,
      status: 'ACTIVE',
    },
    select: { id: true },
  });
  if (!activeActor) throw forbidden();

  const canViewAll = permissions?.has('calendar.view.all') ?? false;
  const canViewTeam = permissions?.has('calendar.view.team') ?? false;
  if (!canViewAll && !canViewTeam) {
    throw forbidden('Vous n’avez pas accès au calendrier de cette activité.');
  }

  const teams = await db.team.findMany({
    where: {
      id: { in: requestedTeamIds },
      organizationId: actor.organizationId,
      active: true,
      ...(!canViewAll
        ? {
            OR: [
              ...(actor.primaryTeamId ? [{ id: actor.primaryTeamId }] : []),
              { managerId: actor.id },
              {
                ruleEditors: {
                  some: { userId: actor.id },
                },
              },
              {
                memberships: {
                  some: {
                    userId: actor.id,
                    ...membershipOverlapsPeriodWhere(window),
                  },
                },
              },
            ],
          }
        : {}),
    },
    select: { id: true },
  });
  const featureStates = await getFeatureStates(actor.organizationId, teams.map((team) => team.id));
  const visibleTeamIds = teams.map((team) => team.id);
  if (visibleTeamIds.length === 0) return [];

  const events = await db.teamEvent.findMany({
    where: {
      organizationId: actor.organizationId,
      teamId: { in: visibleTeamIds },
      startDate: { lte: window.end },
    },
    orderBy: [{ startDate: 'asc' }, { title: 'asc' }],
  });
  const today = todayISO();
  return expandEvents(events, window).filter(({ event, occurrence }) => featureStates.teams[event.teamId].enabled.team_events || occurrence.endDate < today);
}

/**
 * Variante pour les exports externes : applique le scope déjà borné de
 * l'export/abonnement avant de déléguer au même lecteur tenant-safe.
 */
export async function listVisibleTeamEventOccurrencesForScope(
  actor: TeamEventActor,
  input: TeamEventWindow & { scope: CalendarScope },
): Promise<TeamEventWithOccurrence[]> {
  const window = validatedWindow(input);
  if (input.scope === 'OWN') return [];

  const permissions = await getFreshEffectivePermissions(actor.id);
  if (
    (input.scope === 'FULL' && !permissions?.has('calendar.view.all'))
    || (
      input.scope === 'TEAM'
      && !permissions?.has('calendar.view.team')
      && !permissions?.has('calendar.view.all')
    )
  ) {
    throw forbidden('Le périmètre du calendrier n’est plus autorisé.');
  }

  const teams = await db.team.findMany({
    where: {
      organizationId: actor.organizationId,
      active: true,
      ...(input.scope === 'TEAM'
        ? {
            OR: [
              ...(actor.primaryTeamId ? [{ id: actor.primaryTeamId }] : []),
              { managerId: actor.id },
              {
                ruleEditors: {
                  some: { userId: actor.id },
                },
              },
              {
                memberships: {
                  some: {
                    userId: actor.id,
                    ...membershipOverlapsPeriodWhere(window),
                  },
                },
              },
            ],
          }
        : {}),
    },
    select: { id: true },
  });
  return listVisibleTeamEventOccurrences(actor, {
    ...window,
    teamIds: teams.map((team) => team.id),
  });
}

export interface TeamEventConfiguration {
  types: TeamEventType[];
  reminderOptions: TeamEventReminderOption[];
}

/** Catalogue tenant-scoped utilisé par tous les formulaires et rendus. */
export async function listTeamEventConfiguration(
  actor: TeamEventActor,
): Promise<TeamEventConfiguration> {
  const activeActor = await db.user.findFirst({
    where: {
      id: actor.id,
      organizationId: actor.organizationId,
      status: 'ACTIVE',
    },
    select: { id: true },
  });
  if (!activeActor) throw forbidden();
  const [types, reminderOptions] = await Promise.all([
    db.teamEventType.findMany({
      where: { organizationId: actor.organizationId },
      orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
    }),
    db.teamEventReminderOption.findMany({
      where: { organizationId: actor.organizationId },
      orderBy: [{ sortOrder: 'asc' }, { daysBefore: 'asc' }],
    }),
  ]);
  return { types, reminderOptions };
}

export async function createTeamEventType(
  actor: TeamEventActor,
  input: TeamEventTypeInput,
): Promise<TeamEventType> {
  const data = eventTypeInput(input);
  await requireActiveActorPermission(actor, 'calendar.event.config');
  return db.$transaction(async (tx) => {
    const type = await tx.teamEventType.create({
      data: {
        organizationId: actor.organizationId,
        ...data,
      },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'team_event_type.create',
      subjectType: 'team_event_type',
      subjectId: type.id,
      data: {
        label: type.label,
        active: type.active,
        sortOrder: type.sortOrder,
      },
    }, tx);
    return type;
  });
}

export async function updateTeamEventType(
  actor: TeamEventActor,
  typeId: string,
  input: TeamEventTypeInput,
): Promise<TeamEventType> {
  const data = eventTypeInput(input);
  await requireActiveActorPermission(actor, 'calendar.event.config');
  return db.$transaction(async (tx) => {
    const existing = await tx.teamEventType.findFirst({
      where: {
        id: typeId,
        organizationId: actor.organizationId,
      },
    });
    if (!existing) throw notFound('Type d’événement');
    const type = await tx.teamEventType.update({
      where: { id: existing.id },
      data,
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'team_event_type.update',
      subjectType: 'team_event_type',
      subjectId: type.id,
      data: {
        before: {
          label: existing.label,
          active: existing.active,
          sortOrder: existing.sortOrder,
        },
        after: {
          label: type.label,
          active: type.active,
          sortOrder: type.sortOrder,
        },
      },
    }, tx);
    return type;
  });
}

export async function deleteTeamEventType(
  actor: TeamEventActor,
  typeId: string,
): Promise<void> {
  await requireActiveActorPermission(actor, 'calendar.event.config');
  await db.$transaction(async (tx) => {
    const existing = await tx.teamEventType.findFirst({
      where: {
        id: typeId,
        organizationId: actor.organizationId,
      },
      include: { _count: { select: { events: true } } },
    });
    if (!existing) throw notFound('Type d’événement');
    if (existing._count.events > 0) {
      throw conflict(
        'event_type_in_use',
        'Ce type est utilisé. Désactivez-le pour préserver les événements existants.',
      );
    }
    await tx.teamEventType.delete({ where: { id: existing.id } });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'team_event_type.delete',
      subjectType: 'team_event_type',
      subjectId: existing.id,
      data: { label: existing.label },
    }, tx);
  });
}

export async function createTeamEventReminderOption(
  actor: TeamEventActor,
  input: TeamEventReminderOptionInput,
): Promise<TeamEventReminderOption> {
  const data = reminderOptionInput(input);
  await requireActiveActorPermission(actor, 'calendar.event.config');
  return db.$transaction(async (tx) => {
    const option = await tx.teamEventReminderOption.create({
      data: {
        organizationId: actor.organizationId,
        ...data,
      },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'team_event_reminder.create',
      subjectType: 'team_event_reminder',
      subjectId: option.id,
      data: {
        daysBefore: option.daysBefore,
        label: option.label,
        active: option.active,
      },
    }, tx);
    return option;
  });
}

export async function updateTeamEventReminderOption(
  actor: TeamEventActor,
  optionId: string,
  input: TeamEventReminderOptionInput,
): Promise<TeamEventReminderOption> {
  const data = reminderOptionInput(input);
  await requireActiveActorPermission(actor, 'calendar.event.config');
  return db.$transaction(async (tx) => {
    const existing = await tx.teamEventReminderOption.findFirst({
      where: {
        id: optionId,
        organizationId: actor.organizationId,
      },
    });
    if (!existing) throw notFound('Rappel');
    const option = await tx.teamEventReminderOption.update({
      where: { id: existing.id },
      data,
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'team_event_reminder.update',
      subjectType: 'team_event_reminder',
      subjectId: option.id,
      data: {
        before: {
          daysBefore: existing.daysBefore,
          label: existing.label,
          active: existing.active,
          sortOrder: existing.sortOrder,
        },
        after: {
          daysBefore: option.daysBefore,
          label: option.label,
          active: option.active,
          sortOrder: option.sortOrder,
        },
      },
    }, tx);
    return option;
  });
}

export async function deleteTeamEventReminderOption(
  actor: TeamEventActor,
  optionId: string,
): Promise<void> {
  await requireActiveActorPermission(actor, 'calendar.event.config');
  await db.$transaction(async (tx) => {
    const existing = await tx.teamEventReminderOption.findFirst({
      where: {
        id: optionId,
        organizationId: actor.organizationId,
      },
      include: { _count: { select: { events: true } } },
    });
    if (!existing) throw notFound('Rappel');
    if (existing._count.events > 0) {
      throw conflict(
        'event_reminder_in_use',
        'Ce rappel est utilisé. Désactivez-le pour préserver les événements existants.',
      );
    }
    await tx.teamEventReminderOption.delete({ where: { id: existing.id } });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'team_event_reminder.delete',
      subjectType: 'team_event_reminder',
      subjectId: existing.id,
      data: {
        daysBefore: existing.daysBefore,
        label: existing.label,
      },
    }, tx);
  });
}
