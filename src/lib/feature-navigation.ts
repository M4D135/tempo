import type { FeatureKey } from '@/server/domain/feature-configuration';

/** Visibilité calculée côté serveur ; ne remplace jamais les droits métier. */
export type FeatureVisibility = Partial<Record<FeatureKey, boolean>>;
export function featureVisible(features: FeatureVisibility | undefined, key: FeatureKey): boolean {
  return features?.[key] !== false;
}

const ROUTE_FEATURES: readonly [string, FeatureKey][] = [
  ['/planning-equipe/echanges', 'shift_swaps'], ['/planning-equipe/equite', 'shift_equity'],
  ['/planning-equipe', 'team_planning'], ['/equipe-maintenant', 'attendance'],
  ['/pointage', 'attendance'], ['/projection-equipe', 'balance_projection'],
  ['/projection', 'balance_projection'], ['/relais', 'handovers'],
  ['/releve', 'shift_handovers'],
  ['/poser', 'leave_requests'], ['/equipe/absences', 'leave_requests'],
  ['/mes-conges', 'leave_requests'], ['/messagerie', 'messaging'],
];

export function routeFeature(path: string): FeatureKey | null {
  const pathname = path.split(/[?#]/)[0].replace(/\/+$/, '') || '/';
  return ROUTE_FEATURES.find(([route]) => pathname === route || pathname.startsWith(`${route}/`))?.[1] ?? null;
}

export function featureRouteVisible(path: string, features?: FeatureVisibility): boolean {
  const key = routeFeature(path);
  return key === null || featureVisible(features, key);
}

/** Les écritures peuvent être coupées sans faire disparaître les données conservées. */
export function featureHistoryLinks(features?: FeatureVisibility, canManageAttendance = false) {
  return [
    { key: 'leave_requests', label: 'Congés et soldes enregistrés', url: '/mes-conges' },
    { key: 'handovers', label: 'Relais enregistrés', url: '/relais' },
    { key: 'shift_handovers', label: 'Relèves enregistrées', url: '/releve' },
    { key: 'team_planning', label: 'Horaires enregistrés', url: '/planning-equipe' },
    { key: 'shift_swaps', label: 'Échanges enregistrés', url: '/planning-equipe/echanges' },
    { key: 'attendance', label: 'Mes pointages enregistrés', url: '/pointage' },
    { key: 'messaging', label: 'Conversations enregistrées', url: '/messagerie' },
    ...(canManageAttendance ? [{ key: 'attendance', label: 'Suivi d’équipe enregistré', url: '/equipe-maintenant' }] : []),
  ].filter((item) => !featureVisible(features, item.key as FeatureKey));
}
