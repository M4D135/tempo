import { FEATURE_CATALOG, type FeatureChanges, type FeatureKey } from '@/server/domain/feature-configuration';

const CORE_KEYS: FeatureKey[] = ['leave_requests', 'leave_assistance', 'handovers', 'balance_adjustments', 'balance_projection', 'team_planning', 'rotation_groups', 'shift_swaps', 'shift_equity', 'shift_handovers', 'attendance', 'attendance_web', 'attendance_corrections', 'attendance_review', 'skills_watch'];
const leave: FeatureKey[] = ['leave_requests', 'leave_assistance', 'handovers', 'balance_adjustments', 'balance_projection', 'skills_watch'];
const planning: FeatureKey[] = ['team_planning', 'shift_swaps', 'shift_equity', 'shift_handovers'];
const attendance: FeatureKey[] = ['attendance', 'attendance_web', 'attendance_corrections', 'attendance_review'];
export const FEATURE_PROFILES = [
  { id: 'leave', label: 'Congés et relais', description: 'Congés, soldes et continuité, sans gestion des horaires ni pointage.', enabled: leave },
  { id: 'office', label: 'Bureau et planning', description: 'Congés et préparation des horaires, sans groupes de rotation ni badgeuse.', enabled: [...leave, ...planning] },
  { id: 'cycles', label: 'Cycles sans badgeuse', description: 'Planning, rotations et remplacements, sans suivi du temps.', enabled: [...leave, ...planning, 'rotation_groups'] },
  { id: 'complete', label: 'Cycles et badgeuse', description: 'Congés, cycles, remplacements et suivi du temps.', enabled: [...leave, ...planning, 'rotation_groups', ...attendance] },
  { id: 'attendance', label: 'Pointage uniquement', description: 'Badgeuse et suivi du temps, sans congés ni planning. Les règles de pointage restent à configurer.', enabled: attendance },
] as const;
export type FeatureProfileId = typeof FEATURE_PROFILES[number]['id'];
export function featureProfileChanges(id: FeatureProfileId): FeatureChanges {
  const profile = FEATURE_PROFILES.find((item) => item.id === id)!;
  return Object.fromEntries(CORE_KEYS.map((key) => [key, (profile.enabled as readonly string[]).includes(key)]));
}

export interface PreviewFeature {
  key: FeatureKey;
  configured: boolean | null;
  organizationEnabled: boolean;
  initialEnabled: boolean;
  parentKey: FeatureKey | null;
}
/** Aperçu indicatif des dépendances ; le serveur refait toutes les vérifications. */
export function previewFeatureChanges(features: readonly PreviewFeature[], changes: FeatureChanges, teamScope: boolean) {
  const effective = {} as Record<FeatureKey, boolean>;
  for (const definition of FEATURE_CATALOG) {
    const feature = features.find((item) => item.key === definition.key);
    if (!feature) { effective[definition.key] = false; continue; }
    const configured = Object.hasOwn(changes, feature.key) ? changes[feature.key] : feature.configured;
    const own = teamScope ? feature.organizationEnabled && configured !== false : configured ?? feature.initialEnabled;
    effective[feature.key] = own && (feature.parentKey === null || effective[feature.parentKey]);
  }
  return effective;
}
