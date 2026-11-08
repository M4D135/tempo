import { Prisma } from '@/generated/prisma/client';
import type { SafeUser } from '@/server/auth';
import { db } from '@/server/db';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { FEATURE_CATALOG, FeatureConfigurationError, normalizeFeatureChanges, resolveFeatureConfiguration,
  type FeatureChanges, type FeatureFlags, type FeatureKey, type FeatureState } from '@/server/domain/feature-configuration';
import { audit } from './audit';
import { conflict, DomainError, forbidden, notFound } from './errors';
import { withSerializable } from './transactions';
import { cache } from 'react';

export type { FeatureChanges, FeatureKey, FeatureState } from '@/server/domain/feature-configuration';
export { FeatureConfigurationError } from '@/server/domain/feature-configuration';
type Tx = Prisma.TransactionClient;
type Actor = Pick<SafeUser, 'id' | 'organizationId'>;
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const validId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value;
function validateScopeInput(input: unknown, allowNullTeam = false): asserts input is { teamId?: string | null } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new FeatureConfigurationError('invalid_feature_scope', 'Choisissez une entreprise ou une équipe valide.');
  const teamId = (input as { teamId?: unknown }).teamId;
  if (teamId !== undefined && !(allowNullTeam && teamId === null) && !validId(teamId)) throw new FeatureConfigurationError('invalid_feature_scope', 'L’identifiant d’équipe est invalide. Rechargez la page.');
}

/** Verrou de la ligne Organization, partagé ou exclusif. Les écrivains de
 * Organization.settings le prennent en exclusif (organization-settings.ts). */
export async function lockOrganizationRow(tx: Tx, organizationId: string, exclusive: boolean) {
  try {
    // La clé n'est jamais modifiée. NO KEY UPDATE reste compatible avec les
    // références d'audit des anciens flux tenant déjà un verrou Team/User.
    const mode = exclusive ? Prisma.sql`FOR NO KEY UPDATE` : Prisma.sql`FOR SHARE`;
    const organization = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM "Organization" WHERE id = ${organizationId} ${mode}`);
    if (!organization.length) throw notFound('Organisation');
  } catch (error) {
    // L'adapter PG enveloppe SQLSTATE 40001 de queryRaw en P2010. Ne traduire
    // que ce conflit connu vers le code repris par withSerializable.
    const cause = error instanceof Prisma.PrismaClientKnownRequestError ? record(record(error.meta?.driverAdapterError).cause) : {};
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2010' && cause.originalCode === '40001') {
      throw new Prisma.PrismaClientKnownRequestError('La configuration a changé pendant l’attente du verrou.', { code: 'P2034', clientVersion: error.clientVersion });
    }
    throw error;
  }
}

/** À prendre AVANT les verrous Team/User, dans la transaction de mutation.
 * L'exclusif de configuration attend la fin des intentions déjà autorisées. */
export async function lockFeatureConfiguration(tx: Tx, organizationId: string) {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`tempo:features:${organizationId}`}, 0))`);
  await lockOrganizationRow(tx, organizationId, false);
}
async function lockConfigurationWrite(tx: Tx, organizationId: string) {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`tempo:features:${organizationId}`}, 0))`);
  await lockOrganizationRow(tx, organizationId, true);
}

async function readOrganization(organizationId: string, tx: Tx) {
  const organization = await tx.organization.findUnique({ where: { id: organizationId },
    select: { id: true, name: true, messagingEnabled: true, dailyMessagesEnabled: true, schoolHolidaysZone: true, featureConfiguration: true } });
  if (!organization) throw notFound('Organisation');
  const currentLegacy: Partial<FeatureFlags> = { messaging: organization.messagingEnabled, daily_messages: organization.dailyMessagesEnabled,
    school_holidays: organization.schoolHolidaysZone !== null };
  const storedDefaults = record(organization.featureConfiguration?.legacyDefaults);
  // Les anciens interrupteurs restent des miroirs compatibles. Leurs valeurs
  // initiales sont figées au premier changement pour un retour fiable à l'héritage.
  const legacy = { ...currentLegacy };
  for (const key of ['messaging', 'daily_messages'] as const) if (typeof storedDefaults[key] === 'boolean') legacy[key] = storedDefaults[key] as boolean;
  return { organization, currentLegacy, legacy };
}

/** Constat U9 : hors transaction, une seule lecture par rendu et par périmètre
 * (arguments primitifs, mémoïsés par React pour la requête en cours). */
const cachedFeatureStates = cache((organizationId: string, teamKey: string) => loadFeatureStates(organizationId, teamKey ? teamKey.split(',') : [], db));

/** Lecture interne : n'accorde aucun droit. Le service appelant garde ses ACL. */
export async function getFeatureStates(organizationId: string, teamIds: readonly string[], tx: Tx = db): Promise<{ organization: FeatureState; teams: Record<string, FeatureState> }> {
  // Périmètre invalide : pas de mémoïsation, la lecture le refuse elle-même.
  if (tx === db && validId(organizationId) && Array.isArray(teamIds) && teamIds.every((id) => validId(id) && !id.includes(','))) {
    return cachedFeatureStates(organizationId, [...new Set(teamIds)].sort().join(','));
  }
  return loadFeatureStates(organizationId, teamIds, tx);
}

async function loadFeatureStates(organizationId: string, teamIds: readonly string[], tx: Tx): Promise<{ organization: FeatureState; teams: Record<string, FeatureState> }> {
  if (!validId(organizationId) || !Array.isArray(teamIds) || teamIds.some((id) => !validId(id))) throw new FeatureConfigurationError('invalid_feature_scope', 'Choisissez un périmètre valide.');
  const ids = [...new Set(teamIds)];
  if (ids.length > 1000 || ids.some((id) => !id)) throw new DomainError('feature_scope_limit', 'Limitez la consultation à 1 000 équipes.', 422);
  const [{ organization, legacy }, teams] = await Promise.all([
    readOrganization(organizationId, tx),
    ids.length ? tx.team.findMany({ where: { organizationId, id: { in: ids } }, select: { id: true, featureConfiguration: true } }) : Promise.resolve([]),
  ]);
  if (teams.length !== ids.length || teams.some((team) => team.featureConfiguration && team.featureConfiguration.organizationId !== organizationId)) throw notFound('Équipe');
  const base = { organizationValues: organization.featureConfiguration?.values, organizationDisabledAt: organization.featureConfiguration?.disabledAt,
    organizationVersion: organization.featureConfiguration?.version ?? 0, legacy };
  return { organization: resolveFeatureConfiguration(base).state,
    teams: Object.fromEntries(teams.map((team) => [team.id, resolveFeatureConfiguration({ ...base, teamId: team.id,
      teamOverrides: team.featureConfiguration?.overrides, teamDisabledAt: team.featureConfiguration?.disabledAt, teamVersion: team.featureConfiguration?.version ?? 0 }).state])) };
}

export async function getFeatureState(organizationId: string, input: { teamId?: string | null } = {}, tx: Tx = db): Promise<FeatureState> {
  validateScopeInput(input, true);
  const states = await getFeatureStates(organizationId, input.teamId ? [input.teamId] : [], tx);
  return input.teamId ? states.teams[input.teamId] : states.organization;
}
export async function requireFeatureEnabled(tx: Tx, organizationId: string, key: FeatureKey, input: { teamId?: string | null } = {}) {
  await lockFeatureConfiguration(tx, organizationId);
  const state = await getFeatureState(organizationId, input, tx);
  if (state.enabled[key] !== true) {
    const label = FEATURE_CATALOG.find((feature) => feature.key === key)?.label ?? 'Cette fonctionnalité';
    throw new DomainError('feature_disabled', `La fonctionnalité « ${label} » est désactivée pour ce périmètre. Les éléments déjà engagés restent consultables.`, 403);
  }
  return state;
}

async function permissionsFor(actor: Actor, tx: Tx) {
  const active = await tx.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } });
  if (!active) throw forbidden();
  const permissions = await getFreshEffectivePermissions(actor.id);
  if (!permissions) throw forbidden();
  return permissions;
}
function managedTeamWhere(actor: Actor, permissions: NonNullable<Awaited<ReturnType<typeof getFreshEffectivePermissions>>>): Prisma.TeamWhereInput {
  return { organizationId: actor.organizationId, active: true, ...(permissions.has('team.manage') ? {} : {
    OR: [{ managerId: actor.id }, { ruleEditors: { some: { userId: actor.id, role: { in: ['OWNER', 'DEPUTY'] } } } }],
  }) };
}
export async function listFeatureConfigurationScopes(actor: Actor) {
  const permissions = await permissionsFor(actor, db);
  const teams = permissions.has('team.manage') || permissions.has('coverage.rule.manage.assigned')
    ? await db.team.findMany({ where: managedTeamWhere(actor, permissions), select: { id: true, name: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }], take: 1001 }) : [];
  if (teams.length > 1000) throw new DomainError('feature_scope_limit', 'Plus de 1 000 équipes à administrer. Contactez un administrateur.', 422);
  return { canManageOrganization: permissions.has('user.manage'), teams };
}

export interface FeatureConfigurationDto {
  scope: 'ORGANIZATION' | 'TEAM'; organization: { id: string; name: string }; team: { id: string; name: string } | null;
  version: number; organizationVersion: number; canManage: true;
  features: ReturnType<typeof resolveFeatureConfiguration>['features']; warnings: string[];
}
async function configurationDto(actor: Actor, teamId: string | undefined, tx: Tx, legacyDailyPermission = false): Promise<FeatureConfigurationDto> {
  const permissions = await permissionsFor(actor, tx);
  if (!teamId && !permissions.has('user.manage') && !(legacyDailyPermission && permissions.has('daily-message.manage.all'))) throw forbidden('La configuration de l’entreprise est réservée à son administration.');
  if (teamId && !permissions.has('team.manage') && !permissions.has('coverage.rule.manage.assigned')) throw forbidden('Vous ne pouvez pas configurer cette équipe.');
  const team = teamId ? await tx.team.findFirst({ where: { ...managedTeamWhere(actor, permissions), id: teamId }, select: { id: true, name: true, featureConfiguration: true } }) : null;
  if (teamId && (!team || (team.featureConfiguration && team.featureConfiguration.organizationId !== actor.organizationId))) throw forbidden('Cette équipe ne fait pas partie de votre périmètre de responsabilité.');
  const { organization, legacy } = await readOrganization(actor.organizationId, tx);
  const resolved = resolveFeatureConfiguration({ organizationValues: organization.featureConfiguration?.values,
    organizationDisabledAt: organization.featureConfiguration?.disabledAt, organizationVersion: organization.featureConfiguration?.version ?? 0,
    teamId, teamOverrides: team?.featureConfiguration?.overrides, teamDisabledAt: team?.featureConfiguration?.disabledAt, teamVersion: team?.featureConfiguration?.version ?? 0, legacy });
  return { scope: teamId ? 'TEAM' : 'ORGANIZATION', organization: { id: organization.id, name: organization.name }, team: team ? { id: team.id, name: team.name } : null,
    version: resolved.state.version, organizationVersion: resolved.state.organizationVersion, canManage: true, features: resolved.features,
    warnings: ['Désactiver arrête les nouvelles utilisations sans supprimer l’historique, les soldes ni le planning publié.',
      'Les présences déjà ouvertes et les dossiers déjà engagés restent accessibles pour être terminés. Les réglages métier datés sont conservés.'] };
}
export async function getFeatureConfiguration(actor: Actor, input: { teamId?: string } = {}): Promise<FeatureConfigurationDto> {
  validateScopeInput(input);
  return db.$transaction((tx) => configurationDto(actor, input.teamId, tx), { isolationLevel: 'RepeatableRead' });
}
export interface UpdateFeatureConfigurationInput {
  teamId?: string; expectedVersion: number; expectedOrganizationVersion?: number; changes: FeatureChanges;
}
function validVersion(value: unknown) { return Number.isSafeInteger(value) && Number(value) >= 0; }

async function saveConfiguration(actor: Actor, input: UpdateFeatureConfigurationInput, tx: Tx, legacyDailyPermission = false) {
  const changes = normalizeFeatureChanges(input.changes, !!input.teamId);
  if (!validVersion(input.expectedVersion) || (input.teamId && !validVersion(input.expectedOrganizationVersion))) throw new FeatureConfigurationError('invalid_feature_version', 'Rechargez la configuration avant de l’enregistrer.');
  await lockConfigurationWrite(tx, actor.organizationId);
  const before = await configurationDto(actor, input.teamId, tx, legacyDailyPermission);
  if (before.version !== input.expectedVersion || (input.teamId && before.organizationVersion !== input.expectedOrganizationVersion)) throw conflict('stale_feature_configuration', 'La configuration a changé. Rechargez la page avant d’appliquer vos choix.');
  if (input.teamId) for (const [key, value] of Object.entries(changes)) {
    if (value === true && !before.features.find((feature) => feature.key === key)!.organizationEnabled) throw new FeatureConfigurationError('organization_feature_disabled', 'L’entreprise a désactivé cette fonctionnalité. Choisissez l’héritage ou la désactivation pour cette équipe.');
  }
  const { organization, currentLegacy, legacy } = await readOrganization(actor.organizationId, tx);
  const existing = input.teamId ? await tx.teamFeatureConfig.findFirst({ where: { organizationId: actor.organizationId, teamId: input.teamId } }) : organization.featureConfiguration;
  const currentValues = record(existing && ('overrides' in existing ? existing.overrides : existing.values));
  const values = { ...currentValues };
  const disabledAt = { ...record(existing?.disabledAt) };
  const now = new Date().toISOString();
  let changed = false;
  for (const [rawKey, value] of Object.entries(changes)) {
    const key = rawKey as FeatureKey;
    if (value === null ? !Object.hasOwn(values, key) : values[key] === value) continue;
    changed = true;
    const previousFlag = before.features.find((feature) => feature.key === key)!;
    if (value === null) { delete values[key]; delete disabledAt[key]; }
    else {
      values[key] = value;
      if (value) delete disabledAt[key];
      else if ((input.teamId ? currentValues[key] !== false : previousFlag.organizationEnabled)) disabledAt[key] = now;
    }
  }
  if (!changed) return before;
  const version = input.expectedVersion + 1;
  if (input.teamId) {
    if (existing) {
      const saved = await tx.teamFeatureConfig.updateMany({ where: { organizationId: actor.organizationId, teamId: input.teamId, version: input.expectedVersion }, data: { version, overrides: json(values), disabledAt: json(disabledAt) } });
      if (saved.count !== 1) throw conflict('stale_feature_configuration', 'La configuration a changé. Rechargez la page.');
    } else await tx.teamFeatureConfig.create({ data: { organizationId: actor.organizationId, teamId: input.teamId, version, overrides: json(values), disabledAt: json(disabledAt) } });
  } else {
    if (existing) {
      const saved = await tx.organizationFeatureConfig.updateMany({ where: { organizationId: actor.organizationId, version: input.expectedVersion }, data: { version, values: json(values), disabledAt: json(disabledAt) } });
      if (saved.count !== 1) throw conflict('stale_feature_configuration', 'La configuration a changé. Rechargez la page.');
    } else await tx.organizationFeatureConfig.create({ data: { organizationId: actor.organizationId, version, values: json(values), disabledAt: json(disabledAt),
      legacyDefaults: json({ messaging: currentLegacy.messaging, daily_messages: currentLegacy.daily_messages }) } });
    const effective = resolveFeatureConfiguration({ organizationValues: values, legacy }).state.enabled;
    const mirrors: { messagingEnabled?: boolean; dailyMessagesEnabled?: boolean } = {};
    if (Object.hasOwn(changes, 'messaging')) mirrors.messagingEnabled = effective.messaging;
    if (Object.hasOwn(changes, 'daily_messages')) mirrors.dailyMessagesEnabled = effective.daily_messages;
    if (Object.keys(mirrors).length) await tx.organization.update({ where: { id: actor.organizationId }, data: mirrors });
  }
  // Un SELECT advisory peut avoir fixé le snapshot avant son attente. Ce
  // témoin sur la ligne permanente force alors une erreur de sérialisation
  // au FOR SHARE/UPDATE suivant, même lors de la première configuration.
  await tx.organization.update({ where: { id: actor.organizationId }, data: { updatedAt: new Date() } });
  await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'features.configuration.updated', subjectType: input.teamId ? 'TeamFeatureConfig' : 'OrganizationFeatureConfig',
    subjectId: input.teamId ?? actor.organizationId, data: { teamId: input.teamId ?? null, previousVersion: before.version, version,
      changes: json(changes), before: json(currentValues), after: json(values) } }, tx);
  return configurationDto(actor, input.teamId, tx, legacyDailyPermission);
}

export async function updateFeatureConfiguration(actor: Actor, input: UpdateFeatureConfigurationInput): Promise<FeatureConfigurationDto> {
  validateScopeInput(input);
  if (!validVersion(input.expectedVersion) || (input.expectedOrganizationVersion !== undefined && !validVersion(input.expectedOrganizationVersion))) throw new FeatureConfigurationError('invalid_feature_version', 'Rechargez la configuration avant de l’enregistrer.');
  normalizeFeatureChanges(input.changes, !!input.teamId);
  return withSerializable((tx) => saveConfiguration(actor, input, tx));
}

/** Les anciens écrans d'activation utilisent la même autorité et le même verrou. */
export async function setLegacyFeatureEnabled(actor: Actor, key: 'messaging' | 'daily_messages', enabled: boolean) {
  if (typeof enabled !== 'boolean') throw new FeatureConfigurationError('invalid_features', 'Choisissez un état activé ou désactivé.');
  return withSerializable(async (tx) => {
    await lockConfigurationWrite(tx, actor.organizationId);
    const before = await configurationDto(actor, undefined, tx, key === 'daily_messages');
    if (before.features.find((feature) => feature.key === key)!.effective === enabled) return before;
    return saveConfiguration(actor, { expectedVersion: before.version, changes: { [key]: enabled } }, tx, key === 'daily_messages');
  });
}
