import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RETENTION, computeCutoffs } from '@/server/domain/retention';

const mocks = vi.hoisted(() => ({
  policy: vi.fn(), createPolicy: vi.fn(), transaction: vi.fn(),
  notificationCount: vi.fn(), auditCount: vi.fn(), requestCount: vi.fn(), messageCount: vi.fn(),
  sessionCount: vi.fn(), accountRequestCount: vi.fn(), operationsCount: vi.fn(), organization: vi.fn(),
}));
vi.mock('@/server/db', () => ({
  db: {
    retentionPolicy: { findUnique: mocks.policy, create: mocks.createPolicy },
    notification: { count: mocks.notificationCount },
    auditEvent: { count: mocks.auditCount },
    leaveRequest: { count: mocks.requestCount },
    message: { count: mocks.messageCount },
    session: { count: mocks.sessionCount },
    accountRequest: { count: mocks.accountRequestCount },
    organization: { findUniqueOrThrow: mocks.organization },
    attendancePunch: { count: mocks.operationsCount },
    attendanceDayApproval: { count: mocks.operationsCount },
    attendanceCorrection: { count: mocks.operationsCount },
    shiftSwapRequest: { count: mocks.operationsCount },
    teamShift: { count: mocks.operationsCount },
    teamPlanningDraft: { count: mocks.operationsCount },
    shiftHandover: { count: mocks.operationsCount },
    $transaction: mocks.transaction,
  },
}));
import { runRetentionPurge } from '@/server/services/retention';

describe('simulation de la rétention', () => {
  const now = new Date('2026-09-05T12:00:00Z');
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.policy.mockResolvedValue(null);
    mocks.createPolicy.mockResolvedValue(DEFAULT_RETENTION);
    mocks.notificationCount.mockResolvedValue(3);
    mocks.auditCount.mockResolvedValue(2);
    mocks.requestCount.mockResolvedValue(1);
    mocks.messageCount.mockResolvedValue(4);
    mocks.sessionCount.mockResolvedValue(5);
    mocks.accountRequestCount.mockResolvedValue(6);
    mocks.operationsCount.mockResolvedValue(0);
    mocks.organization.mockResolvedValue({ timezone: 'Europe/Paris' });
  });

  it('utilise les défauts sans créer de policy ni transaction lors de la première simulation', async () => {
    const result = await runRetentionPurge('org-a', { dryRun: true, now });
    expect(result).toMatchObject({
      dryRun: true, purged: { notifications: 3, auditEvents: 2, requests: 1, messages: 4, sessions: 5, accountRequests: 6 },
    });
    expect(result.cutoffs.notificationsBefore).toBe(computeCutoffs(DEFAULT_RETENTION, now).notificationsBefore.toISOString());
    // 1 825 jours avant le 5 septembre 2026, en date civile de l'organisation.
    expect(result.cutoffs.operationsBeforeDay).toBe('2021-09-06');
    expect(mocks.operationsCount).toHaveBeenCalledTimes(7);
    expect(mocks.createPolicy).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    for (const count of [mocks.notificationCount, mocks.sessionCount]) {
      expect(count).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ user: { organizationId: 'org-a' } }),
      }));
    }
    for (const count of [mocks.auditCount, mocks.requestCount, mocks.messageCount, mocks.accountRequestCount]) {
      expect(count).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ organizationId: 'org-a' }),
      }));
    }
  });

  it('respecte une policy existante et conserve les données intactes', async () => {
    mocks.policy.mockResolvedValue({ ...DEFAULT_RETENTION, notificationsDays: 7 });
    const result = await runRetentionPurge('org-b', { dryRun: true, now });
    expect(result.cutoffs.notificationsBefore).toBe('2026-08-29T12:00:00.000Z');
    expect(mocks.createPolicy).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
