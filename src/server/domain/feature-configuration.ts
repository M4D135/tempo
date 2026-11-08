export const FEATURE_CATALOG = [
  { key: 'leave_requests', label: 'Demandes de congés', description: 'Créer et soumettre des demandes ; les dossiers engagés restent consultables et traitables.', group: 'Congés', parentKey: null, teamScoped: true, defaultEnabled: true },
  { key: 'leave_assistance', label: 'Aide au choix des dates', description: 'Disponibilités et propositions de dates pendant la préparation d’une demande.', group: 'Congés', parentKey: 'leave_requests', teamScoped: true, defaultEnabled: true },
  { key: 'handovers', label: 'Passations et relais', description: 'Solliciter un collègue et partager les consignes de passation.', group: 'Congés', parentKey: 'leave_requests', teamScoped: true, defaultEnabled: true },
  { key: 'balance_adjustments', label: 'Demandes de correction de solde', description: 'Demander une correction justifiée ; les décisions en attente restent traitables.', group: 'Soldes', parentKey: null, teamScoped: true, defaultEnabled: true },
  { key: 'balance_projection', label: 'Projection des soldes', description: 'Consulter l’évolution prévisionnelle des droits. Le registre des soldes reste conservé.', group: 'Soldes', parentKey: null, teamScoped: true, defaultEnabled: true },
  { key: 'team_planning', label: 'Planning et cycles', description: 'Préparer et publier les horaires d’équipe. Le planning déjà publié reste disponible.', group: 'Planning', parentKey: null, teamScoped: true, defaultEnabled: true },
  { key: 'rotation_groups', label: 'Groupes de rotation', description: 'Enregistrer les groupes et appliquer leurs cycles à plusieurs personnes.', group: 'Planning', parentKey: 'team_planning', teamScoped: true, defaultEnabled: true },
  { key: 'shift_swaps', label: 'Échanges et remplacements', description: 'Proposer des échanges et préparer les remplacements de service.', group: 'Planning', parentKey: 'team_planning', teamScoped: true, defaultEnabled: true },
  { key: 'shift_equity', label: 'Équilibre des horaires', description: 'Comparer la répartition des nuits, week-ends et volumes planifiés.', group: 'Planning', parentKey: 'team_planning', teamScoped: true, defaultEnabled: true },
  { key: 'shift_handovers', label: 'Cahier de relève', description: 'Partager les consignes, incidents et suites à donner entre services, avec une lecture confirmée par version.', group: 'Planning', parentKey: 'team_planning', teamScoped: true, defaultEnabled: false },
  { key: 'attendance', label: 'Pointage', description: 'Utiliser le suivi du temps. Les présences ouvertes peuvent toujours être terminées.', group: 'Pointage', parentKey: null, teamScoped: true, defaultEnabled: true },
  { key: 'attendance_web', label: 'Badgeuse web', description: 'Commencer une présence depuis Tempo, selon les règles de pointage datées de l’équipe.', group: 'Pointage', parentKey: 'attendance', teamScoped: true, defaultEnabled: true },
  { key: 'attendance_corrections', label: 'Corrections de pointage', description: 'Proposer une correction de chronologie ; les traces d’origine restent conservées.', group: 'Pointage', parentKey: 'attendance', teamScoped: true, defaultEnabled: true },
  { key: 'attendance_review', label: 'Vérification du pointage', description: 'Examiner les écarts et valider les journées, sans les qualifier automatiquement d’absences.', group: 'Pointage', parentKey: 'attendance', teamScoped: true, defaultEnabled: true },
  { key: 'team_events', label: 'Événements d’équipe', description: 'Créer des événements collectifs et leurs rappels.', group: 'Calendrier', parentKey: null, teamScoped: true, defaultEnabled: true },
  { key: 'calendar_subscriptions', label: 'Abonnements calendrier', description: 'Consulter les calendriers Tempo dans un agenda compatible.', group: 'Calendrier', parentKey: null, teamScoped: false, defaultEnabled: true },
  { key: 'school_holidays', label: 'Vacances scolaires', description: 'Afficher les périodes scolaires de la zone configurée pour l’entreprise.', group: 'Calendrier', parentKey: null, teamScoped: false, defaultEnabled: false },
  { key: 'messaging', label: 'Messagerie interne', description: 'Envoyer des messages privés. Les conversations existantes restent consultables.', group: 'Communication', parentKey: null, teamScoped: false, defaultEnabled: true },
  { key: 'daily_messages', label: 'Messages du jour', description: 'Afficher les bandeaux configurés pour chaque équipe.', group: 'Communication', parentKey: null, teamScoped: true, defaultEnabled: false },
  { key: 'birthdays', label: 'Anniversaires', description: 'Afficher les célébrations selon les préférences de confidentialité de chacun.', group: 'Ambiances', parentKey: null, teamScoped: false, defaultEnabled: true },
  { key: 'seasonal_ambience', label: 'Décors saisonniers', description: 'Afficher les ambiances et décorations configurées pour l’entreprise.', group: 'Ambiances', parentKey: null, teamScoped: false, defaultEnabled: true },
  { key: 'exports', label: 'Exports', description: 'Produire les fichiers autorisés par les droits de la personne connectée.', group: 'Pilotage', parentKey: null, teamScoped: false, defaultEnabled: true },
  { key: 'skills_watch', label: 'Veille des compétences', description: 'Repérer les compétences critiques à sécuriser dans les équipes du périmètre.', group: 'Pilotage', parentKey: null, teamScoped: true, defaultEnabled: true },
] as const;

export type FeatureKey = typeof FEATURE_CATALOG[number]['key'];
export type FeatureFlags = Record<FeatureKey, boolean>;
export type FeatureChanges = Partial<Record<FeatureKey, boolean | null>>;
export type FeatureSource = 'DEFAULT' | 'LEGACY' | 'ORGANIZATION' | 'TEAM';
export interface FeatureState {
  enabled: FeatureFlags;
  /** Valeur propre, sans dépendance au module parent ; le plafond entreprise reste appliqué. */
  configuredEnabled: FeatureFlags;
  disabledSince: Record<FeatureKey, string | null>;
  version: number;
  organizationVersion: number;
  teamId: string | null;
}
export class FeatureConfigurationError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'FeatureConfigurationError'; }
}
const keys = new Set<string>(FEATURE_CATALOG.map((feature) => feature.key));
export function isFeatureKey(value: string): value is FeatureKey { return keys.has(value); }
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function normalizeFeatureChanges(value: unknown, teamScope: boolean): FeatureChanges {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new FeatureConfigurationError('invalid_features', 'Choisissez les fonctionnalités à modifier.');
  const entries = Object.entries(value);
  if (!entries.length || entries.length > FEATURE_CATALOG.length) throw new FeatureConfigurationError('invalid_features', 'Choisissez au moins une fonctionnalité du catalogue.');
  for (const [key, enabled] of entries) {
    if (!isFeatureKey(key) || (enabled !== null && typeof enabled !== 'boolean')) throw new FeatureConfigurationError('invalid_features', 'Une fonctionnalité ou sa valeur est inconnue. Rechargez la page.');
    if (teamScope && !FEATURE_CATALOG.find((feature) => feature.key === key)!.teamScoped) throw new FeatureConfigurationError('organization_feature', 'Cette fonctionnalité se règle uniquement pour l’entreprise.');
  }
  return Object.fromEntries(entries) as FeatureChanges;
}

export interface FeatureConfigurationSnapshot {
  organizationValues?: unknown;
  organizationDisabledAt?: unknown;
  teamOverrides?: unknown;
  teamDisabledAt?: unknown;
  legacy?: Partial<FeatureFlags>;
  organizationVersion?: number;
  teamVersion?: number;
  teamId?: string | null;
}
function flag(source: Record<string, unknown>, key: FeatureKey): boolean | null {
  // Une valeur enregistrée corrompue ferme la fonctionnalité ; une clé absente hérite.
  return Object.hasOwn(source, key) ? source[key] === true : null;
}
function instant(source: Record<string, unknown>, key: FeatureKey): string | null {
  const value = source[key];
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}
function firstDisabled(values: Array<string | null>): string | null {
  return values.some((value) => value === null) ? null : values.filter((value): value is string => value !== null).sort()[0] ?? null;
}

export function resolveFeatureConfiguration(input: FeatureConfigurationSnapshot) {
  const organizationValues = object(input.organizationValues);
  const overrides = object(input.teamOverrides);
  const orgDates = object(input.organizationDisabledAt);
  const teamDates = object(input.teamDisabledAt);
  const enabled = {} as FeatureFlags;
  const configuredEnabled = {} as FeatureFlags;
  const organizationEnabled = {} as FeatureFlags;
  const disabledSince = {} as Record<FeatureKey, string | null>;
  const intrinsicDisabledSince = {} as Record<FeatureKey, string | null>;
  const features = FEATURE_CATALOG.map((feature) => {
    const organizationValue = flag(organizationValues, feature.key);
    const legacyValue = input.legacy?.[feature.key];
    const organizationDefault = typeof legacyValue === 'boolean' ? legacyValue : feature.defaultEnabled;
    const organizationFlag = organizationValue ?? organizationDefault;
    organizationEnabled[feature.key] = organizationFlag;
    const override = input.teamId && feature.teamScoped ? flag(overrides, feature.key) : null;
    configuredEnabled[feature.key] = organizationFlag && override !== false;
    const dates: Array<string | null> = [];
    if (!organizationFlag) dates.push(organizationValue === false ? instant(orgDates, feature.key) : null);
    if (override === false) dates.push(instant(teamDates, feature.key));
    intrinsicDisabledSince[feature.key] = firstDisabled(dates);
    const configured = input.teamId ? override : organizationValue;
    const source: FeatureSource = override !== null ? 'TEAM' : organizationValue !== null ? 'ORGANIZATION' : typeof legacyValue === 'boolean' ? 'LEGACY' : 'DEFAULT';
    return { ...feature, initialEnabled: organizationDefault, configured, inherited: configured === null, effective: false, organizationEnabled: organizationFlag,
      blockedBy: null as FeatureKey | null, source };
  });
  // Le catalogue place les parents avant leurs options : aucune dépendance implicite.
  for (const feature of features) {
    const parent = feature.parentKey;
    const parentEnabled = parent === null || enabled[parent];
    enabled[feature.key] = configuredEnabled[feature.key] && parentEnabled;
    const dates: Array<string | null> = [];
    if (!configuredEnabled[feature.key]) dates.push(intrinsicDisabledSince[feature.key]);
    if (parent !== null && !parentEnabled) dates.push(disabledSince[parent]);
    disabledSince[feature.key] = firstDisabled(dates);
    feature.effective = enabled[feature.key];
    feature.blockedBy = !feature.organizationEnabled ? feature.key : parent !== null && !parentEnabled ? parent : null;
  }
  const state: FeatureState = { enabled, configuredEnabled, disabledSince, version: input.teamId ? input.teamVersion ?? 0 : input.organizationVersion ?? 0,
    organizationVersion: input.organizationVersion ?? 0, teamId: input.teamId ?? null };
  return { state, features, organizationEnabled };
}
