import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ user: vi.fn(), users: vi.fn(), leaves: vi.fn(), workbook: vi.fn(), audit: vi.fn() }));
vi.mock('@/server/services/feature-configuration', async () => (await import('../helpers/feature-configuration')).availableFeatureMocks());
vi.mock('@/server/auth', () => ({ requireUser: mocks.user, SESSION_COOKIE: 'test', AuthError: class extends Error {} }));
vi.mock('@/server/acl/engine', () => ({ getEffectivePermissions: async () => new Set(['calendar.view.self']) }));
vi.mock('@/server/db', () => ({ db: { user: { findMany: mocks.users }, leaveRequest: { findMany: mocks.leaves } } }));
vi.mock('@/server/services/export-sauge-xlsx', () => ({ buildSaugeWorkbook: mocks.workbook }));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));
import { GET } from '@/app/api/v1/exports/calendrier-sauge/route';

const invoke = (query = '') => GET(new Request(`https://tempo.test/api/v1/exports/calendrier-sauge${query}`), { params: Promise.resolve({}) });

describe('année civile de l’export Sauge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    mocks.users.mockResolvedValue([]);
    mocks.leaves.mockResolvedValue([]);
    mocks.workbook.mockResolvedValue({ xlsx: { writeBuffer: async () => new Uint8Array() } });
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    ['Pacific/Kiritimati', '2026-12-31T12:30:00Z', 2027],
    ['America/Los_Angeles', '2027-01-01T00:30:00Z', 2026],
  ])('utilise l’année de la personne en %s', async (timezone, instant, year) => {
    vi.setSystemTime(new Date(instant));
    mocks.user.mockResolvedValue({ id: 'user', organizationId: 'org', timezone });
    const response = await invoke();
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Disposition')).toContain(`sauge-${year}.xlsx`);
    expect(mocks.workbook).toHaveBeenCalledWith({ year, users: [], leaves: [] });
    expect(mocks.leaves).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      organizationId: 'org', startDate: { lte: `${year}-12-31` }, endDate: { gte: `${year}-01-01` },
    }) }));
  });

  it('respecte une année explicite et refuse une année invalide', async () => {
    mocks.user.mockResolvedValue({ id: 'user', organizationId: 'org', timezone: 'Europe/Paris' });
    expect((await invoke('?annee=2032')).status).toBe(200);
    expect(mocks.workbook).toHaveBeenCalledWith(expect.objectContaining({ year: 2032 }));
    mocks.workbook.mockClear();
    expect((await invoke('?annee=oops')).status).toBe(400);
    expect(mocks.workbook).not.toHaveBeenCalled();
  });
});
