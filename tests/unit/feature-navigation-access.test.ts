import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SafeUser } from '@/server/auth';
import { resolveFeatureConfiguration } from '@/server/domain/feature-configuration';
import { getActorFeatureAccess } from '@/server/services/feature-navigation';

const mocks = vi.hoisted(() => ({ permissions: vi.fn(), teams: vi.fn(), memberships: vi.fn(), states: vi.fn(), personal: vi.fn() }));
vi.mock('@/server/db', () => ({ db: { team: { findMany: mocks.teams } } }));
vi.mock('@/server/acl/engine', () => ({ getEffectivePermissions: mocks.permissions }));
vi.mock('@/server/services/team-scope', () => ({ listActiveTeamIdsForUserPeriod: mocks.memberships }));
vi.mock('@/server/services/team-assignment', () => ({ managedOrEditorTeamsWhere: (id: string) => ({ OR: [{ managerId: id }, { ruleEditors: { some: { userId: id, role: { in: ['OWNER', 'DEPUTY'] } } } }] }) }));
vi.mock('@/server/services/feature-configuration', () => ({ getFeatureStates: mocks.states }));
vi.mock('@/server/services/personal-features', () => ({ getPersonalFeatureState: mocks.personal }));
const actor = { id: 'user', organizationId: 'org', status: 'ACTIVE', deletedAt: null, timezone: 'Europe/Paris', primaryTeamId: 'primary' } as SafeUser;

beforeEach(() => { vi.clearAllMocks(); });
describe('visibilité des fonctionnalités sur plusieurs équipes', () => {
  it('garde le périmètre principal canonique pour les congés et agrège la badgeuse sélectionnable', async () => {
    mocks.permissions.mockResolvedValue(new Set(['coverage.rule.manage.assigned']));
    mocks.memberships.mockResolvedValue(['primary', 'secondary']);
    mocks.teams.mockResolvedValueOnce([{ id: 'managed', name: 'Gérée' }]).mockResolvedValueOnce([{ id: 'managed', name: 'Gérée' }]);
    const organization = resolveFeatureConfiguration({}).state;
    const primary = resolveFeatureConfiguration({ teamId: 'primary', teamOverrides: { attendance: false, leave_requests: false } }).state;
    const secondary = resolveFeatureConfiguration({ teamId: 'secondary' }).state;
    const managed = resolveFeatureConfiguration({ teamId: 'managed' }).state;
    mocks.states.mockResolvedValue({ organization, teams: { primary, secondary, managed } });
    mocks.personal.mockResolvedValue(primary);
    const result = await getActorFeatureAccess(actor);
    expect(result.personal.leave_requests).toBe(false);
    expect(result.personal.attendance).toBe(false);
    expect(result.personalTeams.attendance).toBe(true);
    expect(result.managed.team_planning).toBe(true);
    expect(mocks.states).toHaveBeenCalledWith('org', ['primary', 'secondary', 'managed']);
    expect(mocks.personal).toHaveBeenCalledWith('org', 'user');
    expect(mocks.teams.mock.calls[0][0].where).toMatchObject({ organizationId: 'org', active: true, OR: [{ managerId: 'user' }, { ruleEditors: { some: { userId: 'user', role: { in: ['OWNER', 'DEPUTY'] } } } }] });
  });
  it('conserve la lecture globale sans accorder la configuration des équipes', async () => {
    mocks.permissions.mockResolvedValue(new Set(['calendar.view.all']));
    mocks.memberships.mockResolvedValue(['primary']);
    mocks.teams.mockResolvedValue([{ id: 'readable', name: 'Autre équipe visible' }]);
    const organization = resolveFeatureConfiguration({}).state;
    const primary = resolveFeatureConfiguration({ teamId: 'primary', teamOverrides: { team_planning: false } }).state;
    const readable = resolveFeatureConfiguration({ teamId: 'readable' }).state;
    mocks.states.mockResolvedValue({ organization, teams: { primary, readable } });
    mocks.personal.mockResolvedValue(primary);
    const result = await getActorFeatureAccess(actor);
    expect(result.personal.team_planning).toBe(false);
    expect(result.available.team_planning).toBe(true);
    expect(result.managedTeams).toEqual([]);
    expect(result.canManageOrganization).toBe(false);
    expect(mocks.teams.mock.calls[0][0].where).toEqual({ organizationId: 'org', active: true });
  });
  it('rejette un compte archivé avant toute lecture de configuration', async () => {
    await expect(getActorFeatureAccess({ ...actor, deletedAt: new Date() })).rejects.toThrow('Compte inactif');
    expect(mocks.states).not.toHaveBeenCalled();
  });
});
