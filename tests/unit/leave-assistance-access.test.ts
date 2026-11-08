import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  features: vi.fn(), permission: vi.fn(), type: vi.fn(), request: vi.fn(), requests: vi.fn(), user: vi.fn(), users: vi.fn(),
  organization: vi.fn(), simulate: vi.fn(), policy: vi.fn(), schedule: vi.fn(), holidays: vi.fn(), calendars: vi.fn(), balances: vi.fn(),
}));
vi.mock('@/server/db', () => ({ db: {
  leaveType: { findFirst: mock.type }, leaveRequest: { findFirst: mock.request, findMany: mock.requests },
  user: { findFirst: mock.user, findMany: mock.users },
  holidayCalendar: { findMany: mock.calendars },
  organization: { findUnique: mock.organization },
} }));
vi.mock('@/server/acl/engine', () => ({ checkPermission: mock.permission }));
vi.mock('@/server/services/personal-features', () => ({ getPersonalFeatureState: mock.features }));
vi.mock('@/server/services/leave-requests', () => ({ simulateRequest: mock.simulate }));
vi.mock('@/server/services/context', () => ({ getActivePolicy: mock.policy, getScheduleFor: mock.schedule, getHolidaysFor: mock.holidays }));
vi.mock('@/server/services/balances', () => ({ getBalances: mock.balances }));
import { getBackupSuggestions, suggestLeaveAlternatives } from '@/server/services/leave-assistance';
import { computeDuration, defaultSchedule } from '@/server/domain/duration';
import { summarize } from '@/server/domain/balance';
import type { AssistanceRange } from '@/server/domain/leave-assistance';
import type { SafeUser } from '@/server/auth';

const user = { id: 'self', organizationId: 'org-a', timezone: 'Europe/Paris' } as SafeUser;
const input = { leaveTypeId: 'type-a', startDate: '2027-03-08', endDate: '2027-03-08', startPart: 'FULL', endPart: 'FULL' } as const;

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T09:00:00Z')); // Toutes les dates codées en dur restent futures.
});
afterAll(() => vi.useRealTimers());

beforeEach(() => {
  vi.resetAllMocks();
  mock.organization.mockResolvedValue({ settings: {}, timezone: 'Europe/Paris' });
  mock.features.mockResolvedValue({ enabled: { leave_assistance: true } });
  mock.permission.mockResolvedValue(true);
  mock.type.mockResolvedValue({ id: 'type-a' });
  mock.request.mockResolvedValue({ id: 'draft' });
  mock.requests.mockResolvedValue([]);
  mock.policy.mockResolvedValue(null);
  mock.schedule.mockResolvedValue(defaultSchedule());
  mock.holidays.mockResolvedValue(new Set());
  mock.calendars.mockResolvedValue([{ id: 'calendar-a', holidays: [] }]);
  mock.simulate.mockImplementation(async (_user, range: AssistanceRange) => {
    const duration = computeDuration({ ...range, schedule: defaultSchedule(), holidays: new Set() });
    const yearly = new Map<number, number>();
    for (const day of duration.breakdown) {
      if (day.charged <= 0) continue;
      const year = Number(day.date.slice(0, 4));
      yearly.set(year, (yearly.get(year) ?? 0) + day.charged);
    }
    return {
      duration, perYear: [...yearly].map(([year, quantity]) => ({ year, quantity })),
      coverage: { blocked: false, alerts: [], worst: { available: 3 } }, balance: { sufficient: true },
    };
  });
});

it('refuse les deux aides avant de charger le planning lorsque l’option est désactivée', async () => {
  mock.features.mockResolvedValue({ enabled: { leave_assistance: false } });
  await expect(getBackupSuggestions(user, input)).rejects.toMatchObject({ code: 'feature_disabled' });
  await expect(suggestLeaveAlternatives(user, input)).rejects.toMatchObject({ code: 'feature_disabled' });
  expect(mock.features).toHaveBeenCalledWith('org-a', 'self');
  expect(mock.type).not.toHaveBeenCalled();
  expect(mock.requests).not.toHaveBeenCalled();
  expect(mock.simulate).not.toHaveBeenCalled();
});

describe('alternatives et demandes en attente non réservées', () => {
  const unreservedPolicy = {
    reserveOnSubmit: false, balanceRequired: true, allowNegative: false, negativeLimit: 0,
    minimumNoticeDays: 0, maximumConsecutiveDays: null,
  };

  function available(days: number) {
    return [{ summary: summarize([{ type: 'ALLOCATION', quantity: days }]) }];
  }

  beforeEach(() => {
    mock.type.mockResolvedValue({ id: 'type-a', requiresBalance: true });
    mock.policy.mockResolvedValue(unreservedPolicy);
    mock.balances.mockResolvedValue(available(5));
  });

  it('refuse 2 jours si 4 jours PENDING non réservés consomment déjà un solde de 5', async () => {
    const pending = { ...input, startDate: '2027-07-05', endDate: '2027-07-08' };
    mock.requests.mockImplementation(async ({ where }) => where.status === 'PENDING' ? [pending] : []);
    const result = await suggestLeaveAlternatives(user, { ...input, endDate: '2027-03-09' });
    expect(result).toEqual([]);
    expect(mock.balances).toHaveBeenCalledWith('self', '2027-01-01', 'type-a', 'org-a');
    expect(mock.requests).toHaveBeenCalledWith(expect.objectContaining({ where: {
      organizationId: 'org-a', userId: 'self', leaveTypeId: 'type-a', status: 'PENDING',
      startDate: { lte: '2027-12-31' }, endDate: { gte: '2027-01-01' },
    } }));
  });

  it('recalcule le reliquat annuel avec les fériés sans réimputer toute une demande à cheval sur deux années', async () => {
    const pending = { ...input, startDate: '2026-12-31', endDate: '2027-01-04', chargedQuantity: 99 };
    mock.requests.mockImplementation(async ({ where }) => where.status === 'PENDING' ? [pending] : []);
    mock.holidays.mockResolvedValue(new Set(['2027-01-01']));
    mock.balances.mockResolvedValue(available(2));
    const result = await suggestLeaveAlternatives(user, input);
    expect(result).toHaveLength(3); // 1 jour en 2027 + 1 jour proposé = 2.
    expect(mock.holidays).toHaveBeenCalledWith('self', { start: '2026-12-31', end: '2027-01-04' });
  });

  it('contrôle séparément chaque année d’une alternative franchissant le 31 décembre', async () => {
    const pending = { ...input, startDate: '2027-07-05', endDate: '2027-07-06' };
    mock.requests.mockImplementation(async ({ where }) => where.status === 'PENDING' && where.endDate.gte === '2027-01-01' ? [pending] : []);
    mock.balances.mockImplementation(async (_user, date) => available(date === '2027-01-01' ? 2 : 10));
    const result = await suggestLeaveAlternatives(user, { ...input, startDate: '2026-12-30', endDate: '2026-12-31' });
    expect(result).toHaveLength(3);
    expect(result.some((row) => row.startDate === '2026-12-31')).toBe(false);
    expect(mock.balances).toHaveBeenCalledWith('self', '2026-01-01', 'type-a', 'org-a');
    expect(mock.balances).toHaveBeenCalledWith('self', '2027-01-01', 'type-a', 'org-a');
  });

  it('respecte le découvert permis par la politique applicable aux dates proposées', async () => {
    const pending = { ...input, startDate: '2027-07-05', endDate: '2027-07-05' };
    mock.requests.mockImplementation(async ({ where }) => where.status === 'PENDING' ? [pending] : []);
    mock.balances.mockResolvedValue(available(1));
    mock.policy.mockResolvedValue({ ...unreservedPolicy, allowNegative: true, negativeLimit: 1 });
    expect(await suggestLeaveAlternatives(user, input)).toHaveLength(3);
    mock.policy.mockResolvedValue({ ...unreservedPolicy, allowNegative: true, negativeLimit: 0 });
    expect(await suggestLeaveAlternatives(user, input)).toEqual([]);
  });

  it('ne recompte pas les demandes déjà réservées et exclut le brouillon personnel repris', async () => {
    mock.policy.mockResolvedValue({ ...unreservedPolicy, reserveOnSubmit: true });
    expect(await suggestLeaveAlternatives(user, input)).toHaveLength(3);
    expect(mock.balances).not.toHaveBeenCalled();
    mock.policy.mockResolvedValue(unreservedPolicy);
    expect(await suggestLeaveAlternatives(user, { ...input, excludeRequestId: 'own-draft' })).toHaveLength(3);
    expect(mock.requests).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      userId: 'self', organizationId: 'org-a', status: 'PENDING', id: { not: 'own-draft' },
    }) }));
  });

  it('écarte une alternative si la simulation fraîche ne retrouve plus le même décompte', async () => {
    mock.simulate.mockResolvedValue({
      duration: { chargedDays: 0.5 }, perYear: [{ year: 2027, quantity: 0.5 }],
      coverage: { blocked: false, alerts: [], worst: null }, balance: { sufficient: true },
    });
    expect(await suggestLeaveAlternatives(user, input)).toEqual([]);
    expect(mock.balances).not.toHaveBeenCalled();
  });
});

describe('aide au planning : accès serveur', () => {
  it('refuse l’utilisateur sans droit de demande avant toute lecture métier', async () => {
    mock.permission.mockResolvedValue(false);
    await expect(getBackupSuggestions(user, input)).rejects.toThrow();
    expect(mock.type).not.toHaveBeenCalled();
  });
  it('ne révèle aucune disponibilité sans droit calendrier', async () => {
    mock.permission.mockImplementation(async (_id, permission) => permission === 'request.create.self');
    expect(await getBackupSuggestions(user, input)).toEqual({ canView: false, colleagues: [], truncated: false });
    expect(mock.user).not.toHaveBeenCalled();
  });
  it('borne le type et le brouillon au propriétaire et à son organisation', async () => {
    mock.request.mockResolvedValue(null);
    await expect(suggestLeaveAlternatives(user, { ...input, excludeRequestId: 'foreign' })).rejects.toThrow();
    expect(mock.type).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'type-a', organizationId: 'org-a', active: true } }));
    expect(mock.request).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'foreign', userId: 'self', organizationId: 'org-a', status: { in: ['DRAFT', 'CHANGES_REQUESTED'] } } }));
    expect(mock.simulate).not.toHaveBeenCalled();
  });
  it('ne propose pas une période sans solde suffisant ou avec une alerte', async () => {
    mock.simulate.mockResolvedValueOnce({ coverage: { blocked: true, alerts: [], worst: null }, balance: null });
    mock.simulate.mockResolvedValueOnce({ coverage: { blocked: false, alerts: [], worst: null }, balance: { sufficient: false } });
    mock.simulate.mockResolvedValueOnce({ coverage: { blocked: false, alerts: [{ level: 'warn' }], worst: null }, balance: null });
    const result = await suggestLeaveAlternatives(user, input);
    expect(result).toHaveLength(3);
    expect(mock.simulate).toHaveBeenCalledTimes(6);
    expect(result.every((row) => row.chargedDays === 1)).toBe(true);
    expect(mock.requests).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId: 'self', organizationId: 'org-a' }) }));
  });
  it('renvoie seulement des champs de disponibilité sans motif ni type privé', async () => {
    const person = { id: 'self', firstName: 'Alex', lastName: 'Test', displayName: null, primaryTeamId: 'team', primaryTeam: { id: 'team', organizationId: 'org-a', active: true }, memberships: [], workSchedule: { days: defaultSchedule() }, site: null, leaveRequests: [] };
    mock.user.mockResolvedValue(person);
    mock.users.mockResolvedValue([{ ...person, id: 'backup', leaveRequests: [{ ...input, status: 'APPROVED', privateReason: 'PRIVATE', leaveType: { label: 'PRIVATE' } }] }]);
    const result = await getBackupSuggestions(user, input);
    expect(result.colleagues[0].unavailable).toBe(2);
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(mock.users).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: 'org-a', status: 'ACTIVE' }) }));
  });
  it('utilise le calendrier unique sans site et ne suppose pas une disponibilité avec un calendrier étranger ou absent', async () => {
    const person = { id: 'self', firstName: 'Alex', lastName: 'Test', displayName: null, primaryTeamId: 'team', primaryTeam: { id: 'team', organizationId: 'org-a', active: true }, memberships: [], workSchedule: { days: defaultSchedule() }, site: null, leaveRequests: [] };
    mock.user.mockResolvedValue(person);
    mock.users.mockResolvedValue([
      { ...person, id: 'no-site' },
      { ...person, id: 'foreign-calendar', site: { holidayCalendarId: 'foreign' } },
      { ...person, id: 'missing-calendar', site: { holidayCalendarId: null } },
    ]);
    mock.calendars.mockResolvedValue([{ id: 'calendar-a', holidays: [{ date: input.startDate }] }]);
    const result = await getBackupSuggestions(user, input);
    expect(result.colleagues.find((row) => row.id === 'no-site')).toMatchObject({ availabilityKnown: true, unavailable: 2 });
    expect(result.colleagues.filter((row) => row.id !== 'no-site').every((row) => !row.availabilityKnown && row.available === 0)).toBe(true);
    expect(mock.calendars).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: 'org-a' } }));
  });
});
