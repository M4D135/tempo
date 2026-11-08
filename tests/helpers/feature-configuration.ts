import { vi } from 'vitest';
import { resolveFeatureConfiguration } from '@/server/domain/feature-configuration';

/** Organisation synthétique avec fonctions disponibles pour les tests unitaires
 * d'autres services. Les vraies gardes et transitions sont testées sur PostgreSQL. */
export function availableFeatureMocks() {
  const organization = resolveFeatureConfiguration({ legacy: { daily_messages: true, school_holidays: true } }).state;
  return {
    getFeatureState: vi.fn(async () => organization),
    getFeatureStates: vi.fn(async (_organizationId: string, teamIds: readonly string[]) => ({
      organization,
      teams: Object.fromEntries(teamIds.map((teamId) => [teamId, { ...organization, teamId }])),
    })),
    requireFeatureEnabled: vi.fn(async () => organization),
    lockFeatureConfiguration: vi.fn(async () => undefined),
  };
}

export function availableFeatureNavigationMocks() {
  const flags = resolveFeatureConfiguration({}).state.enabled;
  return { getActorFeatureAccess: vi.fn(async () => ({ organization: flags, personal: flags, managed: flags, available: flags })) };
}
