import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ user: vi.fn(), permissions: vi.fn(), read: vi.fn(), preview: vi.fn(), compare: vi.fn() }));
vi.mock('@/server/auth', () => ({ requireUser: mocks.user }));
vi.mock('@/server/acl/engine', () => ({ getEffectivePermissions: mocks.permissions }));
vi.mock('@/lib/rate-limit', () => ({ takeRateLimit: () => ({ allowed: true }) }));
vi.mock('@/server/services/excel-workbook', () => ({ readExcelWorkbook: mocks.read, workbookPreview: mocks.preview }));
vi.mock('@/server/services/excel-reconciliation', () => ({ compareTeamExcel: mocks.compare }));
import { inspectExcelAction, compareExcelAction } from '@/app/(app)/admin/rapprochement-excel/actions';

function form() {
  const data = new FormData();
  data.set('file', new File(['synthetic'], 'fixture.xlsx'));
  data.set('mapping', JSON.stringify({ sheet: 0, format: 'grid', headerRow: 1, personColumn: 1, startColumn: 2, endColumn: 3,
    startPartColumn: 0, endPartColumn: 0, firstDateColumn: 2, absenceMarkers: 'ABS', absenceColors: [],
    from: '2030-01-07', to: '2030-01-07', includeWeekends: false }));
  return data;
}

describe('actions Excel réservées à l’administration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user.mockResolvedValue({ id: 'actor', organizationId: 'org' });
    mocks.read.mockResolvedValue([{ name: 'Fixture', rows: [] }]);
    mocks.preview.mockReturnValue([]);
    mocks.compare.mockResolvedValue({ differences: [], people: 0 });
  });

  it.each([[], ['calendar.view.team'], ['calendar.view.all'], ['export.all']])('refuse des permissions insuffisantes %j avant même la lecture du classeur', async (...permissions) => {
    mocks.permissions.mockResolvedValue(new Set(permissions));
    expect(await inspectExcelAction(form())).toMatchObject({ ok: false, error: expect.stringContaining('droits d’export administratif') });
    expect(await compareExcelAction(form())).toMatchObject({ ok: false });
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.compare).not.toHaveBeenCalled();
  });

  it.each(['calendar.view.team', 'calendar.view.all'])('accepte export.all et %s sans créer une opération d’import', async (calendar) => {
    mocks.permissions.mockResolvedValue(new Set(['export.all', calendar]));
    expect(await inspectExcelAction(form())).toMatchObject({ ok: true });
    expect(await compareExcelAction(form())).toMatchObject({ ok: true, result: { differences: [], people: 0 } });
    expect(mocks.compare).toHaveBeenCalledOnce();
    expect(mocks.compare.mock.calls[0][0]).toEqual({ id: 'actor', organizationId: 'org' });
  });

  // Divers (A §13) : un classeur démesuré est refusé avant toute lecture.
  it('refuse un classeur de plus de 2 Mo sans le lire', async () => {
    mocks.permissions.mockResolvedValue(new Set(['export.all', 'calendar.view.all']));
    const data = form();
    data.set('file', new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'enorme.xlsx'));
    expect(await inspectExcelAction(data)).toMatchObject({ ok: false, error: expect.stringContaining('2 Mo') });
    expect(mocks.read).not.toHaveBeenCalled();
  });
});
