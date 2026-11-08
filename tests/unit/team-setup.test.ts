import { describe, expect, it } from 'vitest';
import { assessTeamSetup, type TeamSetupInput } from '@/server/domain/team-setup';
import { resolveFeatureConfiguration } from '@/server/domain/feature-configuration';
import { defaultTeamPlanningSettings } from '@/server/domain/team-planning';

const date = '2030-05-06';
function input(): TeamSetupInput {
  return { date, features: resolveFeatureConfiguration({}).state.enabled, members: [{ id: 'person', hasWorkSchedule: true }],
    revisions: [{ version: 1, effectiveFrom: date, settings: defaultTeamPlanningSettings(date, 'Europe/Paris') }], assignments: [],
    policies: [{ version: 1, effectiveFrom: date, attendanceEnabled: true, webClockEnabled: true, timeZone: 'Europe/Paris' }], hasPublishedWindow: true };
}
describe('vérification datée du parcours équipe', () => {
  it('ne considère jamais les révisions futures comme déjà applicables', () => {
    const data = input();
    data.revisions[0].effectiveFrom = '2030-05-07'; data.policies[0].effectiveFrom = '2030-05-07';
    const state = assessTeamSetup(data);
    expect(state.settings).toBeNull(); expect(state.policy).toBeNull();
    expect(state.missing.map((check) => check.step)).toEqual(expect.arrayContaining(['schedule', 'attendance']));
    expect(assessTeamSetup({ ...data, date: '2030-05-07' }).missing).toEqual([]);
  });
  it('le pointage seul ne nécessite ni planning ni groupe de rotation', () => {
    const data = input(); data.features.team_planning = false; data.revisions = []; data.hasPublishedWindow = false;
    expect(assessTeamSetup(data).missing).toEqual([]);
    expect(assessTeamSetup({ ...data, members: [] }).missing).toMatchObject([{ step: 'rotations' }]);
  });
  it('le bureau suit la semaine individuelle, sans inventer un besoin de rotation', () => {
    const data = input();
    expect(assessTeamSetup(data).missing).toEqual([]);
    data.members[0].hasWorkSchedule = false;
    expect(assessTeamSetup(data).missing).toEqual([]);
    expect(assessTeamSetup(data).checks.find((check) => check.step === 'schedule')?.detail).toContain('semaine par défaut');
  });
  it('vérifie le cycle choisi, le poste et les bornes inclusives de chaque affectation', () => {
    const data = input(); const settings = data.revisions[0].settings;
    settings.mode = 'CYCLE'; settings.namedCycles = [{ code: 'nuit', label: 'Nuits', ...settings.cycle }];
    data.assignments = [{ userId: 'person', startDate: date, endDate: date, positionCode: settings.positions[0].code, cycleCode: 'nuit' }];
    expect(assessTeamSetup(data).missing).toEqual([]);
    data.assignments[0].cycleCode = 'supprime';
    expect(assessTeamSetup(data).missing).toMatchObject([{ step: 'rotations' }]);
    data.assignments[0].cycleCode = null;
    expect(assessTeamSetup(data).missing).toEqual([]);
    expect(assessTeamSetup({ ...data, date: '2030-05-07' }).missing).toMatchObject([{ step: 'rotations' }]);
    data.assignments.push({ ...data.assignments[0] });
    expect(assessTeamSetup(data).missing).toMatchObject([{ step: 'rotations' }]);
  });
  it('ne confond pas module autorisé, règle datée active et planning publié', () => {
    const data = input(); data.policies[0].webClockEnabled = false; data.hasPublishedWindow = false;
    expect(assessTeamSetup(data).missing.map((check) => check.step)).toEqual(['attendance', 'review']);
    data.features.attendance_web = false;
    expect(assessTeamSetup(data).missing.map((check) => check.step)).toEqual(['review']);
  });
});
