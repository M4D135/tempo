import { describe, expect, it } from 'vitest';
import { FEATURE_CATALOG, normalizeFeatureChanges, resolveFeatureConfiguration } from '@/server/domain/feature-configuration';

describe('catalogue et héritage des fonctionnalités', () => {
  it('préserve les capacités historiques et les modules historiquement optionnels', () => {
    const { state } = resolveFeatureConfiguration({});
    expect(FEATURE_CATALOG).toHaveLength(23);
    expect(new Set(FEATURE_CATALOG.map((feature) => feature.key)).size).toBe(23);
    expect(state.enabled).toMatchObject({ attendance: true, attendance_web: true, team_planning: true, leave_requests: true, messaging: true, daily_messages: false, school_holidays: false, shift_handovers: false });
    expect(state).toMatchObject({ version: 0, organizationVersion: 0, teamId: null });
  });
  it('reprend les interrupteurs existants sans les réactiver ni réécrire', () => {
    const { state, features } = resolveFeatureConfiguration({ legacy: { messaging: false, daily_messages: true, school_holidays: true } });
    expect(state.enabled).toMatchObject({ messaging: false, daily_messages: true, school_holidays: true });
    expect(features.find((feature) => feature.key === 'messaging')).toMatchObject({ source: 'LEGACY', configured: null, inherited: true });
  });
  it('une équipe hérite et peut se désactiver sans changer les autres', () => {
    const input = { organizationValues: { daily_messages: true }, organizationVersion: 3 };
    expect(resolveFeatureConfiguration({ ...input, teamId: 'a', teamOverrides: { daily_messages: false }, teamVersion: 2 }).state).toMatchObject({ enabled: { daily_messages: false }, version: 2, organizationVersion: 3 });
    expect(resolveFeatureConfiguration({ ...input, teamId: 'b' }).state.enabled.daily_messages).toBe(true);
  });
  it('une surcharge locale ne franchit pas la désactivation entreprise', () => {
    const { state, features } = resolveFeatureConfiguration({ organizationValues: { attendance: false }, teamId: 'a', teamOverrides: { attendance: true, attendance_web: true } });
    expect(state.enabled).toMatchObject({ attendance: false, attendance_web: false, attendance_corrections: false });
    expect(state.configuredEnabled).toMatchObject({ attendance: false, attendance_corrections: true });
    expect(features.find((feature) => feature.key === 'attendance_web')).toMatchObject({ blockedBy: 'attendance' });
  });
  it('désactiver une option ne désactive pas son parent ni ses sœurs', () => {
    const { state } = resolveFeatureConfiguration({ organizationValues: { rotation_groups: false } });
    expect(state.enabled).toMatchObject({ team_planning: true, rotation_groups: false, shift_swaps: true, shift_equity: true });
  });
  it('ignore une surcharge d’équipe sur une fonction entreprise et ferme une valeur corrompue', () => {
    const { state } = resolveFeatureConfiguration({ organizationValues: { team_planning: 'yes' }, teamId: 'a', teamOverrides: { messaging: false } });
    expect(state.enabled).toMatchObject({ team_planning: false, rotation_groups: false, messaging: true });
  });
  it('conserve la première désactivation encore active, y compris celle du parent', () => {
    const first = '2030-01-01T08:00:00.000Z'; const second = '2030-01-02T08:00:00.000Z';
    const { state } = resolveFeatureConfiguration({ organizationValues: { attendance: false }, organizationDisabledAt: { attendance: first }, teamId: 'a', teamOverrides: { attendance_corrections: false }, teamDisabledAt: { attendance_corrections: second } });
    expect(state.disabledSince.attendance_corrections).toBe(first);
    expect(state.disabledSince.attendance_web).toBe(first);
    expect(state.disabledSince.messaging).toBeNull();
  });
  it('ne fabrique pas de date de désactivation historique inconnue', () => {
    const { state } = resolveFeatureConfiguration({ legacy: { daily_messages: false }, teamId: 'a', teamOverrides: { daily_messages: false }, teamDisabledAt: { daily_messages: '2030-01-01T00:00:00Z' } });
    expect(state.disabledSince.daily_messages).toBeNull();
  });
  it.each([{}, { invented: true }, { messaging: 'true' }, [], null])('rejette des choix non reconnus (%j)', (input) => {
    expect(() => normalizeFeatureChanges(input, false)).toThrow();
  });
  it('réserve les options globales à l’entreprise et accepte le retour à l’héritage', () => {
    expect(() => normalizeFeatureChanges({ messaging: false }, true)).toThrow('entreprise');
    expect(normalizeFeatureChanges({ team_planning: null, attendance: false }, true)).toEqual({ team_planning: null, attendance: false });
  });
});
