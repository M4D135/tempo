import { describe, expect, it } from 'vitest';
import { FEATURE_CATALOG, resolveFeatureConfiguration } from '@/server/domain/feature-configuration';
import { FEATURE_PROFILES, featureProfileChanges, previewFeatureChanges } from '@/lib/feature-profiles';
import { featureHistoryLinks, featureRouteVisible } from '@/lib/feature-navigation';
import { shortcutPresetGroups } from '@/lib/nav-order';

describe('profils de fonctionnalités et navigation', () => {
  it.each(FEATURE_PROFILES)('$label conserve les réglages de communication, calendrier, décor et export', (profile) => {
    const changes = featureProfileChanges(profile.id);
    expect(Object.keys(changes).every((key) => FEATURE_CATALOG.some((feature) => feature.key === key && feature.teamScoped))).toBe(true);
    for (const key of ['messaging', 'daily_messages', 'school_holidays', 'team_events', 'calendar_subscriptions', 'birthdays', 'seasonal_ambience', 'exports']) expect(changes).not.toHaveProperty(key);
  });
  it('pointage seul ne dépend pas du planning et ne réactive pas les congés', () => {
    const changes = featureProfileChanges('attendance');
    expect(changes).toMatchObject({ attendance: true, attendance_web: true, attendance_corrections: true, attendance_review: true, team_planning: false, rotation_groups: false, leave_requests: false });
    const initial = resolveFeatureConfiguration({});
    const preview = previewFeatureChanges(initial.features, changes, false);
    expect(preview.attendance_web).toBe(true);
    expect(preview.shift_swaps).toBe(false);
    expect(preview.handovers).toBe(false);
  });
  it('l’aperçu applique les dépendances quand un parent est coupé', () => {
    const initial = resolveFeatureConfiguration({});
    const preview = previewFeatureChanges(initial.features, { team_planning: false, rotation_groups: true }, false);
    expect(preview.rotation_groups).toBe(false);
    expect(preview.shift_swaps).toBe(false);
    expect(preview.attendance).toBe(true);
  });
  it('le retour au réglage initial reprend la valeur historique, même après une activation explicite', () => {
    const initial = resolveFeatureConfiguration({ organizationValues: { messaging: true }, legacy: { messaging: false } });
    expect(initial.state.enabled.messaging).toBe(true);
    expect(previewFeatureChanges(initial.features, { messaging: null }, false).messaging).toBe(false);
  });
  it('un choix équipe ne dépasse pas le plafond entreprise et peut revenir à l’héritage', () => {
    const initial = resolveFeatureConfiguration({ teamId: 'team', organizationValues: { attendance: false }, teamOverrides: { team_planning: false } });
    expect(previewFeatureChanges(initial.features, { attendance: true, team_planning: null }, true)).toMatchObject({ attendance: false, attendance_web: false, team_planning: true });
  });
  it('masque les raccourcis d’écriture tout en proposant les historiques', () => {
    const features = { attendance: false, team_planning: false, shift_swaps: false, leave_requests: false, handovers: false, messaging: false };
    const capabilities = { canCreate: true, canPilot: true, canManageTeams: true, canManageAttendance: true, canViewTeamProjection: true, canValidate: true, canRecordTeam: true, canAdmin: true, canAudit: true, messagingEnabled: true, features };
    const links = shortcutPresetGroups(capabilities).flatMap((group) => group.shortcuts).map((link) => link.url);
    expect(links).not.toContain('/pointage');
    expect(links).not.toContain('/poser');
    expect(links).toContain('/validations');
    expect(featureHistoryLinks(features, true).map((item) => item.url)).toEqual(expect.arrayContaining(['/pointage', '/mes-conges', '/relais', '/planning-equipe', '/planning-equipe/echanges', '/messagerie', '/equipe-maintenant']));
  });
  it('filtre les sous-routes, requêtes et ancres, sans confondre les préfixes voisins', () => {
    expect(featureRouteVisible('/pointage?teamId=t#journee', { attendance: false })).toBe(false);
    expect(featureRouteVisible('/planning-equipe/echanges/detail', { shift_swaps: false, team_planning: true })).toBe(false);
    expect(featureRouteVisible('/pointage-annexe', { attendance: false })).toBe(true);
    expect(featureRouteVisible('/admin/fonctionnalites', { attendance: false })).toBe(true);
  });
});
