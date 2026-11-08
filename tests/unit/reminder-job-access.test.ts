vi.mock('@/server/services/feature-configuration', async () => (await import('../helpers/feature-configuration')).availableFeatureMocks());
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  organization: vi.fn(),
  steps: vi.fn(),
  requests: vi.fn(),
  reminderOptions: vi.fn(),
  teamEvents: vi.fn(),
  manager: vi.fn(),
  members: vi.fn(),
  notify: vi.fn(),
  audit: vi.fn(),
  permissions: vi.fn(),
}));

vi.mock('@/server/db', () => ({
  db: {
    organization: { findUniqueOrThrow: mocks.organization },
    approvalStep: { findMany: mocks.steps },
    leaveRequest: { findMany: mocks.requests },
    teamEventReminderOption: { findMany: mocks.reminderOptions },
    teamEvent: { findMany: mocks.teamEvents },
    user: {
      findFirst: mocks.manager,
      findMany: mocks.members,
    },
  },
}));
vi.mock('@/server/services/notify', () => ({ notify: mocks.notify }));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));
vi.mock('@/server/acl/engine', () => ({ getFreshEffectivePermissions: mocks.permissions }));

import { runRemindersForOrganization } from '@/server/services/reminders';

describe('sécurité des rappels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.steps.mockResolvedValue([]);
    mocks.requests.mockResolvedValue([]);
    mocks.reminderOptions.mockResolvedValue([]);
    mocks.teamEvents.mockResolvedValue([]);
    mocks.members.mockResolvedValue([]);
    mocks.notify.mockResolvedValue('created');
    mocks.permissions.mockResolvedValue(new Set(['request.approve.any']));
  });

  it('borne les destinataires de l’escalade J+5 à l’organisation du job', async () => {
    mocks.organization.mockResolvedValue({
      timezone: 'Europe/Paris',
    });
    mocks.reminderOptions.mockResolvedValue([
      { id: 'reminder-2', daysBefore: 2 },
    ]);
    mocks.steps.mockResolvedValue([{
      id: 'step-1',
      sequence: 1,
      requestVersion: 2,
      approver: {
        id: 'approver-1',
        notifyReminders: true,
        managerId: 'manager-1',
      },
      leaveRequest: {
        id: 'request-1',
        userId: 'requester-1',
        submittedAt: new Date('2026-07-23T10:00:00.000Z'),
        status: 'PENDING', version: 2, events: [],
        user: { firstName: 'Alice', lastName: 'Martin' },
        approvalSteps: [],
      },
    }]);
    mocks.members.mockResolvedValue([{ id: 'admin-1', notifyReminders: true }]);

    await runRemindersForOrganization(
      'org-active',
      new Date('2026-07-28T12:00:00.000Z'),
    );

    // Constat L5 : l'escalade vise les porteurs de request.approve.any de la
    // même organisation, jamais le manager de l'approbateur ni un autre tenant.
    expect(mocks.manager).not.toHaveBeenCalled();
    expect(mocks.members).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        organizationId: 'org-active',
        id: { notIn: ['approver-1', 'requester-1'] },
        OR: expect.arrayContaining([{ isSuperAdmin: true }, { roleAssignments: { some: { role: expect.objectContaining({ organizationId: 'org-active' }) } } }]),
      }),
    }));
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ userId: 'admin-1', type: 'reminder_escalation_j5', organizationId: 'org-active' }));
  });

  it('rappelle une occurrence récurrente aux membres actifs du jour, avec idempotence', async () => {
    mocks.organization.mockResolvedValue({
      timezone: 'Europe/Paris',
    });
    mocks.reminderOptions.mockResolvedValue([
      { id: 'reminder-2', daysBefore: 2 },
    ]);
    mocks.teamEvents.mockResolvedValue([{
      id: 'event-1',
      teamId: 'team-1',
      title: 'Déjeuner ensemble',
      startDate: '2026-01-31',
      endDate: '2026-01-31',
      startPart: 'FULL',
      endPart: 'FULL',
      recurrence: 'MONTHLY',
      recurrenceInterval: 1,
      recurrenceUntil: null,
      reminderOptionId: 'reminder-2',
      team: { name: 'SAM' },
    }]);
    mocks.members.mockResolvedValue([
      { id: 'member-active', notifyReminders: true },
      { id: 'member-optout', notifyReminders: false },
    ]);

    const result = await runRemindersForOrganization(
      'org-active',
      new Date('2026-02-26T12:00:00.000Z'),
    );

    expect(mocks.teamEvents).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        organizationId: 'org-active',
        team: {
          organizationId: 'org-active',
          active: true,
        },
      }),
    }));
    expect(mocks.members).toHaveBeenCalledWith({
      where: expect.objectContaining({
        organizationId: 'org-active',
        status: 'ACTIVE',
        OR: expect.arrayContaining([
          { primaryTeamId: 'team-1' },
          expect.objectContaining({
            memberships: {
              some: expect.objectContaining({ teamId: 'team-1' }),
            },
          }),
        ]),
      }),
      select: {
        id: true,
        notifyReminders: true,
      },
    });
    expect(mocks.notify).toHaveBeenCalledOnce();
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'member-active',
      type: 'reminder_team_event',
      sourceKey: 'reminder:team-event:event-1:2026-02-28',
      actionUrl: '/calendrier?mois=2026-02&equipe=team-1&jour=2026-02-28',
    }));
    expect(result).toMatchObject({ sent: 1, skipped: 1, errors: 0 });
  });

  it('compte une notification déjà présente comme ignorée', async () => {
    mocks.organization.mockResolvedValue({ timezone: 'Europe/Paris' });
    mocks.reminderOptions.mockResolvedValue([
      { id: 'reminder-today', daysBefore: 0 },
    ]);
    mocks.teamEvents.mockResolvedValue([{
      id: 'event-once',
      teamId: 'team-1',
      title: 'Réunion',
      startDate: '2026-08-03',
      endDate: '2026-08-03',
      startPart: 'MORNING',
      endPart: 'MORNING',
      recurrence: 'NONE',
      recurrenceInterval: 1,
      recurrenceUntil: null,
      reminderOptionId: 'reminder-today',
      team: { name: 'Agence' },
    }]);
    mocks.members.mockResolvedValue([
      { id: 'member-1', notifyReminders: true },
    ]);
    mocks.notify.mockResolvedValue('existing');

    const result = await runRemindersForOrganization(
      'org-active',
      new Date('2026-08-03T08:00:00.000Z'),
    );

    expect(mocks.notify).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ sent: 0, skipped: 1, errors: 0 });
  });
});
