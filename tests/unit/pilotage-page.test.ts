vi.mock('@/server/services/feature-navigation', async () => (await import('../helpers/feature-configuration')).availableFeatureNavigationMocks());
vi.mock('@/server/services/feature-configuration', async () => (await import('../helpers/feature-configuration')).availableFeatureMocks());
import { Children, isValidElement, type ReactNode, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultSchedule } from '@/server/domain/duration';

const mocks = vi.hoisted(() => ({
  teams: vi.fn(), members: vi.fn(), decisions: vi.fn(),
  published: vi.fn(),
}));
vi.mock('@/server/services/published-presence', () => ({ loadPublishedPresence: mocks.published }));
vi.mock('@/server/db', () => ({ db: {
  team: { findMany: mocks.teams, count: vi.fn().mockResolvedValue(0) },
  user: { findMany: mocks.members },
  leaveRequest: { count: vi.fn().mockResolvedValue(0) },
} }));
vi.mock('@/server/auth', () => ({ requirePageUser: async () => ({ id: 'manager', organizationId: 'org-a', timezone: 'Europe/Paris' }) }));
vi.mock('@/server/acl/engine', () => ({ getEffectivePermissions: async () => new Set(['request.approve.team', 'calendar.view.team']) }));
vi.mock('@/components/admin-surfaces', () => ({ visibleAdminSurfaces: () => [] }));
vi.mock('@/server/services/team-assignment', () => ({ managedOrEditorTeamsWhere: () => ({ managerId: 'manager' }) }));
vi.mock('@/server/services/approval-inbox', () => ({ countActionableApprovalRequests: async () => 0, listActionableApprovalSteps: async () => [] }));
vi.mock('@/server/services/balance-adjustments', () => ({ countActionableBalanceAdjustments: async () => 0 }));
vi.mock('@/server/services/decision-inbox', () => ({ getDecisionInbox: mocks.decisions }));
vi.mock('@/server/services/daily-messages', () => ({ listDashboardDailyMessages: async () => [] }));

import PilotagePage from '@/app/(app)/pilotage/page';
import { TeamCoveragePanel, type CoverageTeamCard } from '@/app/(app)/pilotage/team-coverage-panel';
import { UpcomingCoveragePanel } from '@/app/(app)/pilotage/upcoming-coverage-panel';
import { SkillCoveragePanel } from '@/app/(app)/pilotage/skill-coverage-panel';
import { DecisionInbox } from '@/components/decision-inbox';
import type { DecisionInboxData } from '@/server/services/decision-inbox';
import type { PilotageSkillWindow } from '@/server/domain/pilotage-skills';
import ApprovalsPage from '@/app/(app)/validations/page';

const team = {
  id: 'team-a', name: 'Activité A', color: '#117788', coverageMode: 'WARN', coverageThresholdType: 'ABSOLUTE',
  minimumAvailable: 2, minimumAvailablePercent: 0,
};

function member(id: string) {
  return {
    id, firstName: id, lastName: '', displayName: null, avatarEmoji: null, avatarColor: null,
    avatarImage: null, avatarZoom: 1, avatarOffsetX: 0, avatarOffsetY: 0,
    primaryTeamId: team.id, memberships: [] as { teamId: string; startDate: Date | null; endDate: Date | null }[],
    skills: [] as { skill: { id: string; name: string; active: boolean; criticality: number; minimumAvailable: number; mode: 'WARN' } }[],
    workSchedule: { days: defaultSchedule() }, site: null,
    leaveRequests: [] as { startDate: string; endDate: string; startPart: string; endPart: string; status: string }[],
  };
}

function findComponent(tree: ReactNode, type: unknown): ReactElement<{ teams: CoverageTeamCard[] }> | undefined {
  let found: ReactElement<{ teams: CoverageTeamCard[] }> | undefined;
  Children.forEach(tree, (child) => {
    if (found || !isValidElement<{ children?: ReactNode }>(child)) return;
    if (child.type === type) found = child as ReactElement<{ teams: CoverageTeamCard[] }>;
    else found = findComponent(child.props.children, type);
  });
  return found;
}

describe('régressions de la page Pilotage avec données simulées', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-07T10:00:00Z'));
    mocks.teams.mockResolvedValue([team]);
    mocks.members.mockResolvedValue([member('a')]);
    mocks.published.mockResolvedValue({ windows: [], shifts: [] });
    mocks.decisions.mockResolvedValue({ items: [], total: 0, urgent: 0, counts: { leave: 0, cancellation: 0, shortening: 0, balance: 0 } });
  });
  afterEach(() => vi.useRealTimers());

  it('remplace le lundi habituel par les horaires publiés de la nuit précédente', async () => {
    mocks.published.mockResolvedValue({ windows: [{ teamId: team.id, startDate: '2026-09-06', endDate: '2026-09-08' }],
      shifts: [{ teamId: team.id, userId: 'a', date: '2026-09-06', startMinute: 1320, endMinute: 360, endDayOffset: 1 }] });
    const page = await PilotagePage({ searchParams: Promise.resolve({ vue: 'presences' }) });
    const panel = findComponent(page, TeamCoveragePanel);
    expect(panel!.props.teams[0].morning.scheduled).toBe(1);
    expect(panel!.props.teams[0].afternoon.scheduled).toBe(0);
  });

  it('ne présente pas un faux déficit avec 2 personnes disponibles et 1 demande en attente', async () => {
    const pending = member('c');
    pending.leaveRequests = [{ startDate: '2026-09-07', endDate: '2026-09-07', startPart: 'FULL', endPart: 'FULL', status: 'PENDING' }];
    mocks.members.mockResolvedValue([member('a'), member('b'), pending]);
    const page = await PilotagePage({ searchParams: Promise.resolve({ vue: 'presences' }) });
    const panel = findComponent(page, TeamCoveragePanel);
    expect(panel).toBeDefined();
    expect(panel!.props.teams[0].morning.below).toBe(false);
    expect(panel!.props.teams[0].afternoon.below).toBe(false);
  });

  it('ne compte pas aujourd’hui une personne rattachée seulement à partir de demain', async () => {
    const future = member('future');
    future.primaryTeamId = 'outside';
    future.memberships = [{ teamId: team.id, startDate: new Date('2026-09-08T00:00:00Z'), endDate: null }];
    mocks.members.mockResolvedValue([member('a'), future]);
    const page = await PilotagePage({ searchParams: Promise.resolve({ vue: 'presences' }) });
    const panel = findComponent(page, TeamCoveragePanel);
    expect(panel!.props.teams[0].morning.scheduled).toBe(1);
    expect(panel!.props.teams[0].morning.below).toBe(true);
    expect(findComponent(page, UpcomingCoveragePanel)).toBeDefined();
    expect(mocks.teams).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ organizationId: 'org-a', managerId: 'manager' }),
    }));
    expect(mocks.members).toHaveBeenLastCalledWith(expect.objectContaining({
      where: expect.objectContaining({ organizationId: 'org-a', status: 'ACTIVE' }),
    }));
  });

  it('affiche les corrections de solde dans la même file sur Pilotage et Pré-validations, même sans équipe', async () => {
    const inbox = { items: [{ id: 'balance:correction', kind: 'balance', href: '/validations/ajustements/correction' }], total: 1, urgent: 1,
      counts: { leave: 0, cancellation: 0, shortening: 0, balance: 1 } };
    mocks.decisions.mockResolvedValue(inbox);
    for (const teams of [[team], []]) {
      mocks.teams.mockResolvedValue(teams);
      const page = await PilotagePage({ searchParams: Promise.resolve({ vue: 'decisions' }) });
      const panel = findComponent(page, DecisionInbox) as unknown as ReactElement<{ data: DecisionInboxData }>;
      expect(panel).toBeDefined();
      expect(panel.props.data).toEqual(inbox);
    }
    const validations = await ApprovalsPage();
    const panel = findComponent(validations, DecisionInbox) as unknown as ReactElement<{ data: DecisionInboxData }>;
    expect(panel.props.data).toEqual(inbox);
  });

  it('ouvre les décisions par défaut quand seule une correction de solde attend une réponse', async () => {
    mocks.decisions.mockResolvedValue({ items: [{ id: 'balance:correction' }], total: 1, urgent: 1, counts: { leave: 0, cancellation: 0, shortening: 0, balance: 1 } });
    const page = await PilotagePage({ searchParams: Promise.resolve({}) });
    expect(findComponent(page, DecisionInbox)).toBeDefined();
  });

  it('remonte une compétence critique perdue même si le seuil global reste couvert', async () => {
    const expert = member('expert');
    expert.skills = [{ skill: { id: 'network', name: 'Réseau', active: true, criticality: 3, minimumAvailable: 1, mode: 'WARN' } }];
    expert.leaveRequests = [{ startDate: '2026-09-08', endDate: '2026-09-08', startPart: 'FULL', endPart: 'FULL', status: 'APPROVED' }];
    mocks.members.mockResolvedValue([member('a'), member('b'), expert]);
    const page = await PilotagePage({ searchParams: Promise.resolve({ vue: 'presences' }) });
    const panel = findComponent(page, SkillCoveragePanel) as unknown as ReactElement<{ window: PilotageSkillWindow }>;
    expect(panel.props.window.slots).toEqual(expect.arrayContaining([expect.objectContaining({ skillId: 'network', date: '2026-09-08', available: 0, confirmedBelow: true })]));
    expect(mocks.members).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({
      skills: expect.objectContaining({ where: { skill: { organizationId: 'org-a', active: true, criticality: 3, mode: { not: 'OFF' }, minimumAvailable: { gt: 0 } } } }),
    }) }));
  });
});
