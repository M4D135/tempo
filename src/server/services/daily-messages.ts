import type { Prisma, DailyMessageMode } from '@/generated/prisma/client';
import type { SessionUser } from '@/server/auth';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { db } from '@/server/db';
import {
  DailyMessageValidationError,
  normalizeDailyMessageConfigInput,
  normalizeDailyMessageInput,
  selectDailyMessage,
  type DailyMessageAppearance,
  type DailyMessageConfigInput,
  type DailyMessageInput,
} from '@/server/domain/daily-messages';
import { audit } from '@/server/services/audit';
import {
  conflict,
  DomainError,
  forbidden,
  notFound,
} from '@/server/services/errors';
import {
  listActiveTeamIdsForUserPeriod,
  membershipOverlapsPeriodWhere,
} from '@/server/services/team-scope';
import { todayISO } from '@/lib/dates';
import { getFeatureState, getFeatureStates, requireFeatureEnabled, setLegacyFeatureEnabled } from './feature-configuration';
import { lockOrganizationSettings } from './organization-settings';
import { withSerializable } from './transactions';

type DailyMessageActor = Pick<
  SessionUser,
  'id' | 'organizationId'
>;

type Tx = Prisma.TransactionClient;

export interface DashboardDailyMessage {
  teamId: string;
  teamName: string;
  teamColor: string;
  teamAvatar: {
    kind: 'EMOJI' | 'IMAGE';
    value: string | null;
    zoom: number;
    offsetX: number;
    offsetY: number;
  };
  label: string | null;
  appearance?: DailyMessageAppearance;
  message: {
    id: string;
    text: string;
  };
}

function messageInput(input: DailyMessageInput) {
  try {
    return normalizeDailyMessageInput(input);
  } catch (error) {
    if (error instanceof DailyMessageValidationError) {
      throw new DomainError(error.code, error.message);
    }
    throw error;
  }
}

function configInput(input: DailyMessageConfigInput) {
  try {
    return normalizeDailyMessageConfigInput(input);
  } catch (error) {
    if (error instanceof DailyMessageValidationError) {
      throw new DomainError(error.code, error.message);
    }
    throw error;
  }
}

async function requireDailyMessageManagement(
  actor: DailyMessageActor,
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
  const manageAll = permissions?.has('daily-message.manage.all') ?? false;
  if (
    !activeActor
    || (!manageAll && !permissions?.has('daily-message.manage.team'))
  ) {
    throw forbidden('Vous ne pouvez pas gérer les messages du jour.');
  }
  return { manageAll };
}

/**
 * Périmètre de gestion des messages du jour : équipes managées, équipes dont
 * l'acteur est éditeur de règle (OWNER/DEPUTY) et équipes auxquelles il est
 * rattaché (principale ou secondaire active). C'est l'ensemble des équipes
 * « affectées » au chef/manager, aligné sur la lecture du bandeau dashboard.
 */
export function manageableDailyMessageTeamsWhere(
  actor: DailyMessageActor,
  manageAll: boolean,
): Prisma.TeamWhereInput {
  if (manageAll) return {};
  return {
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
      {
        memberships: {
          some: {
            userId: actor.id,
            ...membershipOverlapsPeriodWhere({
              start: todayISO(),
              end: todayISO(),
            }),
          },
        },
      },
    ],
  };
}

async function requireManageableTeam(
  tx: Tx,
  actor: DailyMessageActor,
  teamId: string,
  manageAll: boolean,
) {
  const team = await tx.team.findFirst({
    where: {
      id: teamId,
      organizationId: actor.organizationId,
      active: true,
      ...manageableDailyMessageTeamsWhere(actor, manageAll),
    },
    select: { id: true, name: true },
  });
  if (!team) {
    throw forbidden('Cette équipe ne fait pas partie de votre périmètre de management.');
  }
  return team;
}

async function requireConfigManualMessage(
  tx: Tx,
  actor: DailyMessageActor,
  input: ReturnType<typeof configInput>,
) {
  if (!input.manualMessageId) return null;
  const message = await tx.dailyMessage.findFirst({
    where: {
      id: input.manualMessageId,
      organizationId: actor.organizationId,
      active: true,
      OR: [{ teamId: null }, { teamId: input.teamId }],
    },
    select: { id: true },
  });
  if (!message) {
    throw new DomainError(
      'invalid_manual_message',
      'Le message choisi est inactif ou ne peut pas être affiché dans cette équipe.',
    );
  }
  return message;
}

async function assertUpdatePreservesManualSelections(
  tx: Tx,
  actor: DailyMessageActor,
  messageId: string,
  input: ReturnType<typeof messageInput>,
) {
  const selections = await tx.dailyMessageConfig.findMany({
    where: {
      organizationId: actor.organizationId,
      manualMessageId: messageId,
      mode: 'MANUAL',
    },
    select: {
      teamId: true,
      team: { select: { name: true } },
    },
  });
  if (selections.length === 0) return;
  if (!input.active) {
    throw conflict(
      'daily_message_in_manual_use',
      'Ce message est affiché manuellement par une équipe. Changez d’abord sa sélection avant de le désactiver.',
    );
  }
  const incompatibleTeam = selections.find((selection) => (
    input.teamId !== null && input.teamId !== selection.teamId
  ));
  if (incompatibleTeam) {
    throw conflict(
      'daily_message_team_in_manual_use',
      `Ce message est sélectionné par « ${incompatibleTeam.team.name} ». Changez d’abord son choix avant de modifier la portée.`,
    );
  }
}

/**
 * Lecture dashboard : équipes auxquelles le membre appartient à cette date,
 * ou toutes les équipes du tenant pour le god mode Administration. Chaque
 * équipe garde son bandeau et son identité visuelle.
 */
export async function listDashboardDailyMessages(
  actor: DailyMessageActor,
  civilDate: string,
): Promise<DashboardDailyMessage[]> {
  const [activeActor, permissions] = await Promise.all([
    db.user.findFirst({
      where: {
        id: actor.id,
        organizationId: actor.organizationId,
        status: 'ACTIVE',
      },
      select: {
        id: true,
        organization: {
          select: { dailyMessagesEnabled: true },
        },
      },
    }),
    getFreshEffectivePermissions(actor.id),
  ]);
  if (
    !activeActor
    || !(await getFeatureState(actor.organizationId)).enabled.daily_messages
  ) return [];

  const scopedTeamIds = permissions?.has('daily-message.manage.all')
    ? (await db.team.findMany({
        where: {
          organizationId: actor.organizationId,
          active: true,
        },
        select: { id: true },
      })).map((team) => team.id)
    : await listActiveTeamIdsForUserPeriod({
        organizationId: actor.organizationId,
        userId: actor.id,
        period: { start: civilDate, end: civilDate },
      });
  if (scopedTeamIds.length === 0) return [];
  const features = await getFeatureStates(actor.organizationId, scopedTeamIds);
  const teamIds = scopedTeamIds.filter((id) => features.teams[id].enabled.daily_messages);
  if (teamIds.length === 0) return [];

  const [teams, candidates] = await Promise.all([
    db.team.findMany({
      where: {
        id: { in: teamIds },
        organizationId: actor.organizationId,
        active: true,
        dailyMessageConfig: { is: { enabled: true } },
      },
      orderBy: [{ name: 'asc' }],
      select: {
        id: true,
        name: true,
        color: true,
        avatarKind: true,
        avatarValue: true,
        avatarZoom: true,
        avatarOffsetX: true,
        avatarOffsetY: true,
        dailyMessageConfig: {
          select: {
            label: true,
            enabled: true,
            mode: true,
            filterThemes: true,
            filterTones: true,
            filterOrigins: true,
            filterCultures: true,
            filterCountries: true,
            manualMessageId: true,
            appearanceBgColor: true,
            appearanceTextColor: true,
            appearanceFontFamily: true,
            appearanceFontScale: true,
            appearanceHeight: true,
          },
        },
      },
    }),
    db.dailyMessage.findMany({
      where: {
        organizationId: actor.organizationId,
        active: true,
        OR: [{ teamId: null }, { teamId: { in: teamIds } }],
      },
      select: {
        id: true,
        teamId: true,
        text: true,
        origin: true,
        culture: true,
        country: true,
        theme: true,
        tone: true,
        active: true,
        author: true,
        source: true,
      },
    }),
  ]);

  return teams.flatMap((team) => {
    const config = team.dailyMessageConfig;
    if (!config) return [];
    const message = selectDailyMessage(candidates, {
      teamId: team.id,
      ...config,
    }, civilDate);
    if (!message) return [];
    return [{
      teamId: team.id,
      teamName: team.name,
      teamColor: team.color,
      teamAvatar: {
        kind: team.avatarKind,
        value: team.avatarValue,
        zoom: team.avatarZoom,
        offsetX: team.avatarOffsetX,
        offsetY: team.avatarOffsetY,
      },
      label: config.label,
      appearance: {
        bgColor: config.appearanceBgColor ?? null,
        textColor: config.appearanceTextColor ?? null,
        fontFamily: config.appearanceFontFamily ?? 'SYSTEM',
        fontScale: config.appearanceFontScale ?? 100,
        height: config.appearanceHeight ?? 'NORMAL',
      },
      message: {
        id: message.id,
        text: message.text,
      },
    }];
  });
}

export async function listDailyMessageManagement(
  actor: DailyMessageActor,
) {
  const { manageAll } = await requireDailyMessageManagement(actor);
  const [features, teams] = await Promise.all([
    getFeatureState(actor.organizationId),
    db.team.findMany({
      where: {
        organizationId: actor.organizationId,
        active: true,
        ...manageableDailyMessageTeamsWhere(actor, manageAll),
      },
      orderBy: [{ name: 'asc' }],
      select: {
        id: true,
        name: true,
        color: true,
        dailyMessageConfig: {
          select: {
            enabled: true,
            label: true,
            mode: true,
            filterThemes: true,
            filterTones: true,
            filterOrigins: true,
            filterCultures: true,
            filterCountries: true,
            manualMessageId: true,
            appearanceBgColor: true,
            appearanceTextColor: true,
            appearanceFontFamily: true,
            appearanceFontScale: true,
            appearanceHeight: true,
          },
        },
      },
    }),
  ]);
  const teamIds = teams.map((team) => team.id);
  const messages = await db.dailyMessage.findMany({
    where: {
      organizationId: actor.organizationId,
      ...(manageAll
        ? {}
        : { OR: [{ teamId: null }, { teamId: { in: teamIds } }] }),
    },
    orderBy: [
      { active: 'desc' },
      { theme: 'asc' },
      { tone: 'asc' },
      { createdAt: 'desc' },
    ],
    select: {
      id: true,
      teamId: true,
      text: true,
      origin: true,
      culture: true,
      country: true,
      theme: true,
      tone: true,
      active: true,
      author: true,
      source: true,
      updatedAt: true,
      team: { select: { name: true } },
    },
  });
  return {
    manageAll,
    featureEnabled: features.enabled.daily_messages,
    teams,
    messages: messages.map((message) => ({
      ...message,
      editable: manageAll || message.teamId !== null,
    })),
  };
}

export async function setDailyMessagesEnabled(
  actor: DailyMessageActor,
  enabled: boolean,
) {
  const { manageAll } = await requireDailyMessageManagement(actor);
  if (!manageAll) {
    throw forbidden(
      'Seule l’administration peut activer ou désactiver ce module.',
    );
  }
  const result = await setLegacyFeatureEnabled(actor, 'daily_messages', enabled);
  return { id: actor.organizationId, dailyMessagesEnabled: result.features.find((feature) => feature.key === 'daily_messages')!.effective };
}

export async function createDailyMessage(
  actor: DailyMessageActor,
  rawInput: DailyMessageInput,
) {
  const input = messageInput(rawInput);
  const { manageAll } = await requireDailyMessageManagement(actor);
  return db.$transaction(async (tx) => {
    if (input.teamId) {
      await requireManageableTeam(tx, actor, input.teamId, manageAll);
    } else if (!manageAll) {
      throw forbidden('Seule l’administration peut enrichir le catalogue commun.');
    }

    const created = await tx.dailyMessage.create({
      data: {
        organizationId: actor.organizationId,
        createdById: actor.id,
        ...input,
      },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'daily_message.create',
      subjectType: 'daily_message',
      subjectId: created.id,
      data: {
        teamId: created.teamId,
        theme: created.theme,
        tone: created.tone,
      },
    }, tx);
    return created;
  });
}

export async function updateDailyMessage(
  actor: DailyMessageActor,
  messageId: string,
  rawInput: DailyMessageInput,
) {
  const input = messageInput(rawInput);
  const { manageAll } = await requireDailyMessageManagement(actor);
  return db.$transaction(async (tx) => {
    const existing = await tx.dailyMessage.findFirst({
      where: { id: messageId, organizationId: actor.organizationId },
      select: { id: true, teamId: true, active: true },
    });
    if (!existing) throw notFound('Message');
    if (existing.teamId) {
      await requireManageableTeam(tx, actor, existing.teamId, manageAll);
    } else if (!manageAll) {
      throw forbidden('Le catalogue commun est réservé à l’administration.');
    }
    if (input.teamId) {
      await requireManageableTeam(tx, actor, input.teamId, manageAll);
    } else if (!manageAll) {
      throw forbidden('Seule l’administration peut créer un message commun.');
    }
    await assertUpdatePreservesManualSelections(
      tx,
      actor,
      existing.id,
      input,
    );

    const updated = await tx.dailyMessage.update({
      where: { id: existing.id },
      data: input,
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'daily_message.update',
      subjectType: 'daily_message',
      subjectId: updated.id,
      data: {
        before: {
          teamId: existing.teamId,
          active: existing.active,
        },
        after: {
          teamId: updated.teamId,
          active: updated.active,
          theme: updated.theme,
          tone: updated.tone,
        },
      },
    }, tx);
    return updated;
  });
}

export async function deleteDailyMessage(
  actor: DailyMessageActor,
  messageId: string,
) {
  const { manageAll } = await requireDailyMessageManagement(actor);
  return db.$transaction(async (tx) => {
    const existing = await tx.dailyMessage.findFirst({
      where: { id: messageId, organizationId: actor.organizationId },
      select: { id: true, teamId: true, theme: true, tone: true },
    });
    if (!existing) throw notFound('Message');
    if (existing.teamId) {
      await requireManageableTeam(tx, actor, existing.teamId, manageAll);
    } else if (!manageAll) {
      throw forbidden('Le catalogue commun est réservé à l’administration.');
    }

    const reset = await tx.dailyMessageConfig.updateMany({
      where: {
        organizationId: actor.organizationId,
        manualMessageId: existing.id,
      },
      data: {
        mode: 'DAILY_RANDOM',
        manualMessageId: null,
      },
    });
    await tx.dailyMessage.delete({ where: { id: existing.id } });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'daily_message.delete',
      subjectType: 'daily_message',
      subjectId: existing.id,
      data: {
        teamId: existing.teamId,
        theme: existing.theme,
        tone: existing.tone,
        resetManualSelections: reset.count,
      },
    }, tx);
  });
}

/**
 * Affecte un message commun à toutes les équipes que l'acteur peut réellement
 * gérer. La configuration et son audit sont atomiques.
 */
export async function broadcastDailyMessage(
  actor: DailyMessageActor,
  messageId: string,
) {
  const { manageAll } = await requireDailyMessageManagement(actor);
  return withSerializable(async (tx) => {
    await requireFeatureEnabled(tx, actor.organizationId, 'daily_messages');
    const message = await tx.dailyMessage.findFirst({
      where: {
        id: messageId,
        organizationId: actor.organizationId,
      },
      select: {
        id: true,
        teamId: true,
        active: true,
      },
    });
    if (!message) throw notFound('Message');
    if (message.teamId !== null) {
      throw new DomainError(
        'daily_message_broadcast_requires_shared',
        'Seul un message du catalogue commun peut être diffusé à plusieurs équipes.',
      );
    }
    if (!message.active) {
      throw new DomainError(
        'daily_message_broadcast_inactive',
        'Réactivez ce message avant de le diffuser.',
      );
    }

    const scopedTeams = await tx.team.findMany({
      where: {
        organizationId: actor.organizationId,
        active: true,
        ...manageableDailyMessageTeamsWhere(actor, manageAll),
      },
      orderBy: [{ name: 'asc' }],
      select: { id: true, name: true },
    });
    const featureStates = await getFeatureStates(actor.organizationId, scopedTeams.map((team) => team.id), tx);
    const teams = scopedTeams.filter((team) => featureStates.teams[team.id].enabled.daily_messages);
    if (teams.length === 0) {
      throw forbidden('Vous n’avez aucune équipe à laquelle diffuser ce message.');
    }

    await Promise.all(teams.map((team) => (
      tx.dailyMessageConfig.upsert({
        where: { teamId: team.id },
        create: {
          organizationId: actor.organizationId,
          teamId: team.id,
          enabled: true,
          label: null,
          mode: 'MANUAL',
          manualMessageId: message.id,
        },
        update: {
          enabled: true,
          mode: 'MANUAL',
          manualMessageId: message.id,
        },
      })
    )));
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'daily_message.broadcast',
      subjectType: 'daily_message',
      subjectId: message.id,
      data: {
        targetTeamIds: teams.map((team) => team.id),
        targetTeamCount: teams.length,
      },
    }, tx);
    return {
      messageId: message.id,
      teamIds: teams.map((team) => team.id),
      count: teams.length,
    };
  });
}

/**
 * Applique la configuration du bandeau d'une équipe (titre, filtres,
 * apparence LED, activation) à toutes les équipes actives de
 * l'organisation. Le mode et le message manuel ne sont copiés que si le
 * message choisi est commun à l'organisation — un message réservé à
 * l'équipe source ne peut pas servir aux autres.
 */
export async function applyDailyMessageConfigToAllTeams(
  actor: DailyMessageActor,
  sourceTeamId: string,
): Promise<{ count: number; modeApplied: boolean }> {
  const { manageAll } = await requireDailyMessageManagement(actor);
  if (!manageAll) {
    throw forbidden('Appliquer un bandeau à toutes les équipes requiert la gestion de tous les messages du jour.');
  }
  return withSerializable(async (tx) => {
    await requireFeatureEnabled(tx, actor.organizationId, 'daily_messages');
    const source = await tx.dailyMessageConfig.findUnique({
      where: { teamId: sourceTeamId },
    });
    if (!source || source.organizationId !== actor.organizationId) {
      throw notFound('Bandeau source introuvable.');
    }
    let copyMode: DailyMessageMode | null = source.mode;
    let copyManualMessageId = source.manualMessageId;
    if (source.mode === 'MANUAL' && source.manualMessageId) {
      const manual = await tx.dailyMessage.findUnique({
        where: { id: source.manualMessageId },
        select: { teamId: true },
      });
      if (manual?.teamId) {
        copyMode = null;
        copyManualMessageId = null;
      }
    }
    const scopedTeams = await tx.team.findMany({
      where: { organizationId: actor.organizationId, active: true },
      select: { id: true },
    });
    const featureStates = await getFeatureStates(actor.organizationId, scopedTeams.map((team) => team.id), tx);
    const teams = scopedTeams.filter((team) => featureStates.teams[team.id].enabled.daily_messages);
    const shared = {
      enabled: source.enabled,
      label: source.label,
      filterThemes: source.filterThemes,
      filterTones: source.filterTones,
      filterOrigins: source.filterOrigins,
      filterCultures: source.filterCultures,
      filterCountries: source.filterCountries,
      appearanceBgColor: source.appearanceBgColor,
      appearanceTextColor: source.appearanceTextColor,
      appearanceFontFamily: source.appearanceFontFamily,
      appearanceFontScale: source.appearanceFontScale,
      appearanceHeight: source.appearanceHeight,
    };
    let count = 0;
    for (const team of teams) {
      if (team.id === sourceTeamId) continue;
      await tx.dailyMessageConfig.upsert({
        where: { teamId: team.id },
        create: {
          organizationId: actor.organizationId,
          teamId: team.id,
          ...shared,
          ...(copyMode ? { mode: copyMode, manualMessageId: copyManualMessageId } : {}),
        },
        update: {
          ...shared,
          ...(copyMode ? { mode: copyMode, manualMessageId: copyManualMessageId } : {}),
        },
      });
      count += 1;
    }
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'daily_message_config.apply_all',
      subjectType: 'team',
      subjectId: sourceTeamId,
      data: {
        teamCount: count,
        modeApplied: copyMode !== null,
      },
    }, tx);
    return { count, modeApplied: copyMode !== null };
  });
}

export interface SharedBannerConfig {
  enabled: boolean;
  label: string | null;
  mode: 'DAILY_RANDOM' | 'MANUAL';
  filterThemes: string[];
  filterTones: string[];
  filterOrigins: string[];
  filterCultures: string[];
  filterCountries: string[];
  manualMessageId: string | null;
  appearanceBgColor: string | null;
  appearanceTextColor: string | null;
  appearanceFontFamily: 'SYSTEM' | 'SERIF' | 'MONO' | 'ROUNDED';
  appearanceFontScale: number;
  appearanceHeight: 'COMPACT' | 'NORMAL' | 'LARGE';
}

const DEFAULT_SHARED_BANNER: SharedBannerConfig = {
  enabled: true,
  label: null,
  mode: 'DAILY_RANDOM',
  filterThemes: [],
  filterTones: [],
  filterOrigins: [],
  filterCultures: [],
  filterCountries: [],
  manualMessageId: null,
  appearanceBgColor: null,
  appearanceTextColor: null,
  appearanceFontFamily: 'SYSTEM',
  appearanceFontScale: 100,
  appearanceHeight: 'NORMAL',
};

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

/** Lecture tolérante du bandeau partagé (settings.dailyMessageShared). */
export async function getSharedDailyMessageConfig(
  organizationId: string,
): Promise<SharedBannerConfig | null> {
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { settings: true },
  });
  const raw = (organization?.settings as Record<string, unknown> | null)?.dailyMessageShared;
  if (raw == null || typeof raw !== 'object') return null;
  const source = raw as Record<string, unknown>;
  const mode = source.mode === 'MANUAL' ? 'MANUAL' : source.mode === 'DAILY_RANDOM' ? 'DAILY_RANDOM' : null;
  if (!mode) return null;
  const fonts = ['SYSTEM', 'SERIF', 'MONO', 'ROUNDED'] as const;
  const heights = ['COMPACT', 'NORMAL', 'LARGE'] as const;
  const scale = typeof source.appearanceFontScale === 'number'
    && source.appearanceFontScale >= 70 && source.appearanceFontScale <= 160
    ? Math.round(source.appearanceFontScale)
    : 100;
  return {
    ...DEFAULT_SHARED_BANNER,
    enabled: source.enabled !== false,
    label: typeof source.label === 'string' ? source.label : null,
    mode,
    filterThemes: stringArray(source.filterThemes),
    filterTones: stringArray(source.filterTones),
    filterOrigins: stringArray(source.filterOrigins),
    filterCultures: stringArray(source.filterCultures),
    filterCountries: stringArray(source.filterCountries),
    manualMessageId: typeof source.manualMessageId === 'string' ? source.manualMessageId : null,
    appearanceBgColor: typeof source.appearanceBgColor === 'string' ? source.appearanceBgColor : null,
    appearanceTextColor: typeof source.appearanceTextColor === 'string' ? source.appearanceTextColor : null,
    appearanceFontFamily: fonts.includes(source.appearanceFontFamily as typeof fonts[number])
      ? source.appearanceFontFamily as typeof fonts[number]
      : 'SYSTEM',
    appearanceFontScale: scale,
    appearanceHeight: heights.includes(source.appearanceHeight as typeof heights[number])
      ? source.appearanceHeight as typeof heights[number]
      : 'NORMAL',
  };
}

/**
 * Enregistre LE bandeau partagé de l'organisation puis le propage à toutes
 * les équipes actives — la configuration partagée remplace celle de chaque
 * équipe. Le message manuel éventuel doit être commun (jamais réservé à une
 * équipe) et actif.
 */
export async function saveSharedDailyMessageConfig(
  actor: DailyMessageActor,
  rawInput: Omit<DailyMessageConfigInput, 'teamId'>,
): Promise<{ count: number }> {
  const { manageAll } = await requireDailyMessageManagement(actor);
  if (!manageAll) {
    throw forbidden('Le bandeau partagé requiert la gestion de tous les messages du jour.');
  }
  const input = configInput({ ...rawInput, teamId: '__shared__' } as DailyMessageConfigInput);
  const { appearance, ...configData } = input;
  const sharedData: Record<string, unknown> = { ...configData };
  delete sharedData.teamId;
  const appearanceData = {
    appearanceBgColor: appearance.bgColor,
    appearanceTextColor: appearance.textColor,
    appearanceFontFamily: appearance.fontFamily,
    appearanceFontScale: appearance.fontScale,
    appearanceHeight: appearance.height,
  };
  const shared = { ...sharedData, ...appearanceData } as Record<string, unknown>;
  return withSerializable(async (tx) => {
    await requireFeatureEnabled(tx, actor.organizationId, 'daily_messages');
    if (sharedData.mode === 'MANUAL' && typeof sharedData.manualMessageId === 'string') {
      const manual = await tx.dailyMessage.findUnique({
        where: { id: sharedData.manualMessageId },
        select: { organizationId: true, teamId: true, active: true },
      });
      if (
        !manual
        || manual.organizationId !== actor.organizationId
        || manual.teamId !== null
        || !manual.active
      ) {
        throw new DomainError(
          'invalid_manual_message',
          'Le message manuel du bandeau partagé doit être un message commun actif de l’organisation.',
        );
      }
    }
    // Rapport G §12 : verrou exclusif de la ligne Organization (après le
    // verrou partagé des fonctionnalités) et relecture fraîche de settings.
    const current = await lockOrganizationSettings(tx, actor.organizationId);
    await tx.organization.update({
      where: { id: actor.organizationId },
      data: {
        settings: {
          ...current,
          dailyMessageShared: shared as Prisma.InputJsonObject,
        },
      },
    });
    const scopedTeams = await tx.team.findMany({
      where: { organizationId: actor.organizationId, active: true },
      select: { id: true },
    });
    const featureStates = await getFeatureStates(actor.organizationId, scopedTeams.map((team) => team.id), tx);
    const teams = scopedTeams.filter((team) => featureStates.teams[team.id].enabled.daily_messages);
    let count = 0;
    for (const team of teams) {
      await tx.dailyMessageConfig.upsert({
        where: { teamId: team.id },
        create: {
          organizationId: actor.organizationId,
          teamId: team.id,
          ...(shared as Record<string, never>),
        },
        update: shared as Record<string, never>,
      });
      count += 1;
    }
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: 'daily_message_config.shared_update',
      subjectType: 'organization',
      subjectId: actor.organizationId,
      data: { teamCount: count },
    }, tx);
    return { count };
  });
}

export async function upsertDailyMessageConfig(
  actor: DailyMessageActor,
  rawInput: DailyMessageConfigInput,
) {
  const input = configInput(rawInput);
  const { appearance, ...configData } = input;
  const { manageAll } = await requireDailyMessageManagement(actor);
  return db.$transaction(async (tx) => {
    await requireManageableTeam(tx, actor, input.teamId, manageAll);
    await requireConfigManualMessage(tx, actor, input);
    const before = await tx.dailyMessageConfig.findUnique({
      where: { teamId: input.teamId },
      select: {
        enabled: true,
        label: true,
        mode: true,
        filterThemes: true,
        filterTones: true,
        filterOrigins: true,
        filterCultures: true,
        filterCountries: true,
        manualMessageId: true,
        appearanceBgColor: true,
        appearanceTextColor: true,
        appearanceFontFamily: true,
        appearanceFontScale: true,
        appearanceHeight: true,
      },
    });
    // L'apparence normalisée est aplanie vers les colonnes Prisma.
    const appearanceData = {
      appearanceBgColor: appearance.bgColor,
      appearanceTextColor: appearance.textColor,
      appearanceFontFamily: appearance.fontFamily,
      appearanceFontScale: appearance.fontScale,
      appearanceHeight: appearance.height,
    };
    const saved = await tx.dailyMessageConfig.upsert({
      where: { teamId: input.teamId },
      create: {
        organizationId: actor.organizationId,
        ...configData,
        ...appearanceData,
      },
      update: {
        ...configData,
        ...appearanceData,
      },
    });
    await audit({
      organizationId: actor.organizationId,
      actorId: actor.id,
      action: before
        ? 'daily_message_config.update'
        : 'daily_message_config.create',
      subjectType: 'team',
      subjectId: input.teamId,
      data: {
        before,
        after: {
          enabled: saved.enabled,
          label: saved.label,
          mode: saved.mode,
          filterThemes: saved.filterThemes,
          filterTones: saved.filterTones,
          filterOrigins: saved.filterOrigins,
          filterCultures: saved.filterCultures,
          filterCountries: saved.filterCountries,
          manualMessageId: saved.manualMessageId,
        },
      },
    }, tx);
    return saved;
  });
}
