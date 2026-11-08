vi.mock('@/server/services/feature-configuration', async () => (await import('../helpers/feature-configuration')).availableFeatureMocks());
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ user: vi.fn(), permission: vi.fn(), requests: vi.fn(), events: vi.fn(), actors: vi.fn(), audit: vi.fn() }));
vi.mock('@/server/auth', () => ({ requireUser: mocks.user, SESSION_COOKIE: 'test', AuthError: class extends Error {
  constructor(public status: number, message: string) { super(message); }
} }));
vi.mock('@/server/acl/engine', () => ({ requirePermission: mocks.user, checkPermission: mocks.permission }));
vi.mock('@/server/db', () => ({ db: { leaveRequest: { findMany: mocks.requests }, auditEvent: { findMany: mocks.events }, user: { findMany: mocks.actors } } }));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));
import { GET as requests } from '@/app/api/v1/exports/demandes/route';
import { GET as audit } from '@/app/api/v1/exports/audit/route';

const invoke = (handler: typeof requests, url: string) => handler(new Request(`https://tempo.test${url}`), { params: Promise.resolve({}) });
const request = { id: 'request', userId: 'user', startDate: '2026-04-01', endDate: '2026-04-01', startPart: 'MORNING', endPart: 'MORNING',
  chargedQuantity: 0.5, status: 'APPROVED', version: 3, submittedAt: new Date('2026-03-01Z'), updatedAt: new Date('2026-03-01Z'),
  user: { email: 'synthetic@example.invalid', firstName: 'Test', lastName: 'Case' }, leaveType: { label: 'Congé', code: 'CP' }, publicComment: '' };

describe('exports complets ou refus explicite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user.mockResolvedValue({ id: 'user', organizationId: 'org', timezone: 'Europe/Paris' });
    mocks.permission.mockResolvedValue(true);
    mocks.requests.mockResolvedValue([]);
    mocks.events.mockResolvedValue([]);
    mocks.actors.mockResolvedValue([]);
  });
  it.each(['legacy', 'interop-v1'])('refuse 10001 demandes sans télécharger une partie (%s)', async (format) => {
    mocks.requests.mockResolvedValue(Array(10_001).fill(request));
    const response = await invoke(requests, `/api/v1/exports/demandes?format=${format}`);
    expect(response.status).toBe(413);
    expect(response.headers.get('Content-Disposition')).toBeNull();
    expect(await response.json()).toMatchObject({ code: 'export_too_large' });
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.requests).toHaveBeenCalledWith(expect.objectContaining({ take: 10_001 }));
  });
  it('accepte exactement 10000 demandes', async () => {
    mocks.requests.mockResolvedValue(Array(10_000).fill(request));
    expect((await invoke(requests, '/api/v1/exports/demandes?format=interop-v1')).status).toBe(200);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ count: 10_000 }) }));
  });
  it('refuse aussi un audit tronqué avant de lire les acteurs', async () => {
    mocks.events.mockResolvedValue(Array(10_001).fill({}));
    const response = await invoke(audit, '/api/v1/exports/audit');
    expect(response.status).toBe(413);
    expect(mocks.actors).not.toHaveBeenCalled();
    expect(response.headers.get('Content-Disposition')).toBeNull();
  });
  it('n’ignore pas un paramètre mal formé et ne lance aucune lecture métier', async () => {
    const response = await invoke(requests, '/api/v1/exports/demandes?annee=not-an-year');
    expect(response.status).toBe(400);
    expect(mocks.requests).not.toHaveBeenCalled();
  });
  it('borne chaque lecture au tenant et ne sélectionne aucun motif privé', async () => {
    await invoke(requests, '/api/v1/exports/demandes?scope=org&format=interop-v1&du=2026-01-01&au=2026-12-31');
    expect(mocks.requests).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId: 'org', user: { organizationId: 'org' }, leaveType: { organizationId: 'org' },
        startDate: { lte: '2026-12-31' }, endDate: { gte: '2026-01-01' } },
      select: expect.objectContaining({ publicComment: false }),
    }));
    const select = mocks.requests.mock.calls[0][0].select;
    expect(select).not.toHaveProperty('privateReason');
    expect(select).not.toHaveProperty('handoverNote');
    expect(select.user.select).not.toHaveProperty('passwordHash');
  });
  it('filtre l’audit sur des jours UTC explicites', async () => {
    await invoke(audit, '/api/v1/exports/audit?du=2026-10-25&au=2026-10-25');
    expect(mocks.events).toHaveBeenCalledWith(expect.objectContaining({ where: {
      organizationId: 'org', createdAt: { gte: new Date('2026-10-25T00:00:00.000Z'), lte: new Date('2026-10-25T23:59:59.999Z') },
    } }));
  });
});
