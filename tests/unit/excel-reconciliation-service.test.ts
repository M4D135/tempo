import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SafeUser } from '@/server/auth';
import type { ExcelMapping } from '@/server/domain/excel-reconciliation';

const mocks = vi.hoisted(() => ({ permissions: vi.fn(), users: vi.fn(), leaves: vi.fn(), transaction: vi.fn(), teams: vi.fn(), audit: vi.fn() }));
vi.mock('@/server/db', () => ({ db: { $transaction: mocks.transaction } }));
vi.mock('@/server/acl/engine', () => ({ getEffectivePermissions: mocks.permissions }));
vi.mock('@/server/services/team-scope', () => ({ listActiveTeamIdsForUserPeriod: mocks.teams }));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));
import { compareTeamExcel } from '@/server/services/excel-reconciliation';

const actor = { id: 'actor', organizationId: 'org', primaryTeamId: 'team' } as SafeUser;
const mapping: ExcelMapping = { sheet: 0, format: 'grid', headerRow: 1, personColumn: 1, startColumn: 2, endColumn: 3,
  startPartColumn: 0, endPartColumn: 0, firstDateColumn: 2, absenceMarkers: 'ABS', absenceColors: [],
  from: '2030-01-07', to: '2030-01-07', includeWeekends: false };
const sheet = { name: 'Fixture', rows: [[{ text: 'Personne' }, { text: '2030-01-07' }], [{ text: 'Alice' }, { text: 'ABS' }]] };
const user = { id: 'alice', email: 'alice@example.invalid', firstName: 'Alice', lastName: 'Synthétique' };

describe('bornes et snapshot du service Excel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.permissions.mockResolvedValue(new Set(['export.all', 'calendar.view.all']));
    mocks.users.mockResolvedValue([user]);
    mocks.leaves.mockResolvedValue([]);
    mocks.teams.mockResolvedValue(['team']);
    mocks.transaction.mockImplementation((callback) => callback({ user: { findMany: mocks.users }, leaveRequest: { findMany: mocks.leaves } }));
  });

  it('refuse plus de 500 personnes avant lecture des absences et ne journalise pas de faux succès', async () => {
    mocks.users.mockResolvedValue(Array(501).fill(user));
    await expect(compareTeamExcel(actor, sheet, mapping)).rejects.toMatchObject({ code: 'excel_scope_large' });
    expect(mocks.leaves).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.users).toHaveBeenCalledWith(expect.objectContaining({ take: 501 }));
  });

  it('refuse 10001 absences plutôt que de comparer une photographie tronquée', async () => {
    mocks.leaves.mockResolvedValue(Array(10_001).fill({ userId: 'alice' }));
    await expect(compareTeamExcel(actor, sheet, mapping)).rejects.toMatchObject({ code: 'excel_scope_large' });
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.leaves).toHaveBeenCalledWith(expect.objectContaining({ take: 10_001 }));
  });

  it('autorise 10000 absences et déduplique les créneaux réellement occupés', async () => {
    mocks.leaves.mockResolvedValue(Array(10_000).fill({ userId: 'alice', startDate: '2030-01-07', endDate: '2030-01-07', startPart: 'FULL', endPart: 'FULL' }));
    expect(await compareTeamExcel(actor, sheet, mapping)).toMatchObject({ people: 1, matchingHalves: 2, excelOnly: 0, tempoOnly: 0 });
  });

  it('lit personnes et absences dans un snapshot cohérent sans sélectionner les informations privées', async () => {
    await compareTeamExcel(actor, sheet, mapping);
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'RepeatableRead' });
    expect(mocks.users).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: 'org', status: 'ACTIVE' }),
      select: { id: true, email: true, firstName: true, lastName: true } }));
    expect(mocks.leaves).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: 'org', userId: { in: ['alice'] },
      status: { in: ['APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'] } }),
      select: { userId: true, startDate: true, endDate: true, startPart: true, endPart: true } }));
    expect(mocks.audit.mock.calls[0][0].data).not.toHaveProperty('rows');
  });

  it('relit le périmètre d’équipe daté et refuse le périmètre personnel avant toute requête métier', async () => {
    mocks.permissions.mockResolvedValue(new Set(['export.all', 'calendar.view.team']));
    await compareTeamExcel(actor, sheet, mapping);
    expect(mocks.teams).toHaveBeenCalledWith({ organizationId: 'org', userId: 'actor', period: { start: mapping.from, end: mapping.to } });
    mocks.transaction.mockClear();
    mocks.permissions.mockResolvedValue(new Set(['request.view.self']));
    await expect(compareTeamExcel(actor, sheet, mapping)).rejects.toMatchObject({ status: 403 });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each([['calendar.view.team'], ['calendar.view.all'], ['export.all']])('refuse des droits insuffisants %j avant le snapshot', async (...permissions) => {
    mocks.permissions.mockResolvedValue(new Set(permissions));
    await expect(compareTeamExcel(actor, sheet, mapping)).rejects.toMatchObject({ status: 403 });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
