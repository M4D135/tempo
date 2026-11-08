import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SafeUser } from '@/server/auth';
const mocks = vi.hoisted(() => ({ policies: vi.fn(), manager: vi.fn(), lastReminder: vi.fn() }));
vi.mock('@/server/db', () => ({ db: { teamAttendancePolicy: { findMany: mocks.policies }, auditEvent: { findFirst: mocks.lastReminder } } }));
vi.mock('@/server/services/attendance-access', () => ({ requireAttendanceManager: mocks.manager, listAttendanceManagedTeams: vi.fn() }));
import { getAttendancePolicyHistory } from '@/server/services/attendance-admin';
const actor = { id: 'actor', organizationId: 'org' } as SafeUser;
const revision = (version: number, effectiveFrom: string) => ({ id: `p${version}`, version, effectiveFrom, timeZone: 'Europe/Paris', workDayStartMinutes: 240, attendanceEnabled: true, webClockEnabled: true, attendanceToleranceMinutes: 5 });

beforeEach(() => { vi.clearAllMocks(); mocks.manager.mockResolvedValue({ id: 'team' }); mocks.lastReminder.mockResolvedValue(null); });
describe('historique administratif des règles de badgeuse', () => {
  it('distingue la règle en vigueur des révisions futures et historiques au jour de travail', async () => {
    mocks.policies.mockResolvedValue([revision(3, '2026-09-09'), revision(2, '2026-09-08'), revision(1, '2026-09-01')]);
    const beforeBoundary = await getAttendancePolicyHistory(actor, 'team', new Date('2026-09-08T01:30:00Z'));
    expect(beforeBoundary.current?.id).toBe('p1');
    expect(beforeBoundary.revisions.map((p) => p.status)).toEqual(['FUTURE', 'FUTURE', 'CURRENT']);
    const afterBoundary = await getAttendancePolicyHistory(actor, 'team', new Date('2026-09-08T02:30:00Z'));
    expect(afterBoundary.current?.id).toBe('p2');
    expect(afterBoundary.revisions.map((p) => p.status)).toEqual(['FUTURE', 'CURRENT', 'PAST']);
    expect(mocks.policies.mock.calls[0][0]).toMatchObject({ where: { organizationId: 'org', teamId: 'team' }, orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }] });
  });
  it('ne présente pas une première règle future comme déjà active', async () => {
    mocks.policies.mockResolvedValue([revision(1, '2026-10-01')]);
    expect((await getAttendancePolicyHistory(actor, 'team', new Date('2026-09-08T12:00:00Z'))).current).toBeNull();
  });
  it('borne le dernier rappel à l’organisation et à l’équipe autorisées', async () => {
    mocks.policies.mockResolvedValue([]); mocks.lastReminder.mockResolvedValue({ createdAt: new Date('2026-09-08T12:00:00Z') });
    expect((await getAttendancePolicyHistory(actor, 'team')).lastReminderAt).toBe('2026-09-08T12:00:00.000Z');
    expect(mocks.lastReminder).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: 'org', subjectType: 'Team', subjectId: 'team', action: 'attendance.reminder.sent' } }));
  });
  it('refuse la lecture avant toute requête de règles si l’équipe n’est pas autorisée', async () => {
    mocks.manager.mockRejectedValue(new Error('interdit'));
    await expect(getAttendancePolicyHistory(actor, 'autre')).rejects.toThrow('interdit');
    expect(mocks.policies).not.toHaveBeenCalled(); expect(mocks.lastReminder).not.toHaveBeenCalled();
  });
});
