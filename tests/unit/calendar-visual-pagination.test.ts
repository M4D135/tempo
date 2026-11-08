import { describe, expect, it } from 'vitest';
import { eachDay, isoWeekday } from '@/lib/dates';
import { MAX_VISUAL_EXPORT_PAGES, type VisualExportSnapshot } from '@/server/domain/calendar-visual-export';
import {
  FRAME,
  MAX_DAYS_PER_PAGE,
  MAX_PERIOD_LAYOUT_DAYS,
  PAPER,
  PNG_MAX_AXIS,
  PNG_MAX_PIXELS,
  buildVisualExportLegend,
  cellDisplay,
  chunkArray,
  chunkRanges,
  estimateTextWidth,
  exportPresets,
  holidayLegendText,
  itemsHeight,
  layoutLegend,
  paginateRows,
  planVisualExport,
  splitDaysByMonth,
  splitDaysByWeeks,
  type ExportPlan,
  type ExportRow,
} from '@/server/domain/calendar-visual-pagination';

type Member = VisualExportSnapshot['groups'][number]['members'][number];

function snapshot(
  start: string,
  end: string,
  groupDefs: Array<{ name: string; members: number }>,
  options: { cell?: (memberIndex: number, date: string) => string; temporary?: boolean; leaveTypes?: VisualExportSnapshot['leaveTypes'] } = {},
): VisualExportSnapshot {
  const days = eachDay(start, end);
  let memberIndex = 0;
  return {
    meta: {
      scopeLabel: 'Test',
      scopeKind: 'all',
      dateRange: { start, end },
      generatedAt: '2026-01-01T00:00:00.000Z',
      timeZone: 'Europe/Paris',
      stateLabel: 'État au 01/01/2026 à 1 h 00',
      format: 'pdf',
      includePending: true,
      provisional: false,
      filters: { search: '', pendingOnly: false },
      memberCount: groupDefs.reduce((sum, group) => sum + group.members, 0),
    },
    leaveTypes: options.leaveTypes ?? [],
    groups: groupDefs.map((group, gi) => ({
      id: `g${gi}`,
      name: group.name,
      members: Array.from({ length: group.members }, (_, mi): Member => {
        const index = memberIndex++;
        return {
          id: `g${gi}-m${mi}`,
          name: `${group.name} ${mi}`,
          groupId: `g${gi}`,
          groupName: group.name,
          ...(options.temporary ? { temporaryContract: mi % 5 === 0 } : {}),
          days: days.map((date) => {
            const value = options.cell?.(index, date) ?? 'present';
            return { date, morning: value, afternoon: value };
          }),
        };
      }),
    })),
  };
}

function coveredMembers(plan: ExportPlan): string[] {
  return plan.pages.flatMap((page) => page.items.flatMap((item) => (item.kind === 'member' ? [plan.rows[item.row].memberId] : [])));
}

describe('Découpage en pages de l’export visuel', () => {
  it('chunkArray et chunkRanges couvrent tout sans trou ni chevauchement', () => {
    expect(chunkArray([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkRanges(5, 2)).toEqual([{ start: 0, end: 2 }, { start: 2, end: 4 }, { start: 4, end: 5 }]);
    expect(chunkRanges(0, 4)).toEqual([]);
    expect(() => chunkArray([1], 0)).toThrow();
  });

  it('aligne les pages « Détaillée » sur des semaines entières, 14 jours au plus', () => {
    const chunks = splitDaysByWeeks(eachDay('2026-03-04', '2026-03-31'), 2);
    expect(chunks.map((chunk) => [chunk[0], chunk[chunk.length - 1]])).toEqual([
      ['2026-03-04', '2026-03-15'],
      ['2026-03-16', '2026-03-29'],
      ['2026-03-30', '2026-03-31'],
    ]);
    for (const chunk of chunks.slice(1)) expect(isoWeekday(chunk[0])).toBe(1);
    expect(splitDaysByMonth(eachDay('2026-01-30', '2026-03-02')).map((chunk) => chunk.length)).toEqual([2, 28, 2]);
  });

  it('couvre tous les jours et toutes les personnes, une seule fois par tranche de jours', () => {
    const plan = planVisualExport(snapshot('2026-03-02', '2026-03-31', [{ name: 'A', members: 40 }, { name: 'B', members: 5 }]), { format: 'pdf', layout: 'detailed' });
    expect(plan.issue).toBeNull();
    expect(plan.days).toHaveLength(30);
    expect(plan.rows).toHaveLength(45);
    expect(new Set(plan.pages.flatMap((page) => page.days)).size).toBe(30);
    const dayChunks = new Set(plan.pages.map((page) => page.days[0]));
    expect(coveredMembers(plan)).toHaveLength(45 * dayChunks.size);
    expect(new Set(coveredMembers(plan)).size).toBe(45);
    for (const page of plan.pages) {
      expect(page.days.length).toBeLessThanOrEqual(MAX_DAYS_PER_PAGE);
      expect(page.memberCount).toBeGreaterThan(0);
      expect(page.total).toBe(plan.pages.length);
      expect(page.height).toBe(PAPER.A4.height);
      expect(itemsHeight(page.items, plan.geometry)).toBeLessThanOrEqual(plan.rowCapacity);
      expect(page.items[0].kind).toBe('group');
    }
    expect(plan.pageCount).toBe(plan.pages.length);
  });

  it('une seule page quand tout tient, avec un en-tête par équipe', () => {
    const plan = planVisualExport(snapshot('2026-03-02', '2026-03-06', [{ name: 'A', members: 3 }, { name: 'B', members: 2 }]), { format: 'pdf', layout: 'detailed' });
    expect(plan.pages).toHaveLength(1);
    expect(plan.pages[0].items.filter((item) => item.kind === 'group')).toHaveLength(2);
    expect(plan.pages[0].days).toHaveLength(5);
  });

  it('équilibre les pages et répète l’en-tête d’équipe (« suite »)', () => {
    const rows: ExportRow[] = Array.from({ length: 19 }, (_, i) => ({ memberId: `m${i}`, name: `P ${i}`, groupId: 'g', groupName: 'Équipe', temporaryContract: false }));
    const capacity = 16 + 18 * 20; // un en-tête + 18 lignes
    const pages = paginateRows(rows, capacity, 20, 16);
    const counts = pages.map((items) => items.filter((item) => item.kind === 'member').length);
    expect(counts).toEqual([10, 9]);
    expect(pages[1][0]).toMatchObject({ kind: 'group', continued: true });
    expect(pages[0][0]).toMatchObject({ kind: 'group', continued: false });
  });

  it('« Un mois par page » en A4 et « Toute la période » en A3 sur une page', () => {
    const team = [{ name: 'A', members: 8 }];
    const month = planVisualExport(snapshot('2026-01-15', '2026-03-10', team), { format: 'pdf', layout: 'month' });
    expect(month.pages.map((page) => page.days.length)).toEqual([17, 28, 10]);
    expect(month.geometry.paper).toBe('A4');
    const period = planVisualExport(snapshot('2026-01-01', '2026-03-31', team), { format: 'pdf', layout: 'period' });
    expect(period.pages).toHaveLength(1);
    expect(period.pages[0].days).toHaveLength(90);
    expect(period.geometry.paper).toBe('A3');
    expect(period.geometry.width).toBeCloseTo(PAPER.A3.width);
    expect(period.geometry.nameCol + 90 * period.geometry.dayCol).toBeLessThanOrEqual(PAPER.A3.width - 2 * period.geometry.margin + 0.001);
  });

  it('refuse « Toute la période » au-delà de six mois, et plafonne le nombre de pages', () => {
    const long = planVisualExport(snapshot('2026-01-01', '2026-12-31', [{ name: 'A', members: 3 }]), { format: 'pdf', layout: 'period' });
    expect(long.issue?.code).toBe('period_too_long');
    expect(long.issue?.message).toContain(String(MAX_PERIOD_LAYOUT_DAYS));
    expect(long.pages).toEqual([]);

    const huge = planVisualExport(snapshot('2026-01-01', '2026-12-31', [{ name: 'A', members: 500 }]), { format: 'pdf', layout: 'detailed' });
    expect(huge.issue?.code).toBe('too_many_pages');
    expect(huge.pageCount).toBeGreaterThan(MAX_VISUAL_EXPORT_PAGES);
    expect(huge.issue?.message).toContain('Un mois par page');
    expect(huge.pages).toEqual([]);
  });

  it('aucune page quand il n’y a aucune personne', () => {
    const plan = planVisualExport(snapshot('2026-03-02', '2026-03-06', []), { format: 'pdf' });
    expect(plan.pages).toEqual([]);
    expect(plan.issue?.code).toBe('empty');
  });
});

describe('Mapping des cellules : aucune case sans repère', () => {
  it('traduit types publics, NV, absence au type non communiqué, présent, férié et non travaillé', () => {
    expect(cellDisplay('type:CP')).toEqual({ kind: 'absent', code: 'CP', pending: false, typeCode: 'CP' });
    expect(cellDisplay('pending:type:CP')).toEqual({ kind: 'pending', code: 'CP', pending: true, typeCode: 'CP' });
    expect(cellDisplay('pending:absent')).toEqual({ kind: 'pending', code: 'ABS', pending: true, typeCode: null });
    expect(cellDisplay('absent')).toEqual({ kind: 'absent', code: 'ABS', pending: false, typeCode: null });
    expect(cellDisplay('present')).toEqual({ kind: 'present', code: '', pending: false, typeCode: null });
    expect(cellDisplay('non_travaille')).toEqual({ kind: 'nonWorking', code: '–', pending: false, typeCode: null });
    expect(cellDisplay('ferie:1er Mai')).toEqual({ kind: 'holiday', code: 'F', pending: false, typeCode: null });
    expect(cellDisplay('hors_equipe')).toEqual({ kind: 'outside', code: '', pending: false, typeCode: null });
    expect(cellDisplay('inconnu')).toEqual({ kind: 'unknown', code: '?', pending: false, typeCode: null });
  });
});

describe('Légende de l’export', () => {
  const leaveTypes = [
    { code: 'CP', label: 'Congés payés', color: '#3366cc' },
    { code: 'RTT', label: 'Réduction du temps de travail', color: '#cc6633' },
    { code: 'FOR', label: 'Formation', color: null },
  ];
  const rich = snapshot('2026-05-01', '2026-05-14', [{ name: 'A', members: 6 }], {
    temporary: true,
    leaveTypes,
    cell: (index, date) => {
      if (date === '2026-05-01') return 'ferie:Fête du travail';
      if (index === 0) return 'type:CP';
      if (index === 1) return 'pending:type:RTT';
      if (index === 2) return 'absent';
      if (index === 3) return 'hors_equipe';
      return isoWeekday(date) >= 6 ? 'non_travaille' : 'present';
    },
  });

  it('explique chaque repère présent avec son libellé public, sans identifiant technique', () => {
    const texts = buildVisualExportLegend(rich).map((entry) => entry.text);
    expect(texts).toEqual(expect.arrayContaining([
      'Présent',
      'CP : Congés payés',
      'RTT : Réduction du temps de travail',
      'ABS : absence (type non communiqué)',
      'NV : en attente de pré-validation',
      'F : jour férié',
      'Week-end',
      '– : non travaillé',
      'Hors de l’équipe à ces dates',
      'Contrat temporaire',
    ]));
    expect(texts.join(' ')).not.toMatch(/type:|pending|non_travaille|hors_equipe|ferie|present\b|_/);
    // Un type inutilisé dans les cases n'est pas annoncé.
    expect(texts.some((text) => text.startsWith('FOR'))).toBe(false);
  });

  it('n’annonce ni NV, ni ABS, ni contrat temporaire quand ils sont absents du document', () => {
    const plain = snapshot('2026-05-04', '2026-05-08', [{ name: 'A', members: 2 }]);
    const texts = buildVisualExportLegend(plain).map((entry) => entry.text);
    expect(texts).not.toContain('NV : en attente de pré-validation');
    expect(texts).not.toContain('ABS : absence (type non communiqué)');
    expect(texts).not.toContain('Contrat temporaire');
    expect(texts).toContain('F : jour férié');
    expect(texts).toContain('Week-end');
  });

  it('répartit la légende sur des lignes qui tiennent dans la largeur et nomme les fériés de la page', () => {
    const entries = buildVisualExportLegend(rich);
    const wide = layoutLegend(entries, 800, true);
    const narrow = layoutLegend(entries, 260, true);
    expect(narrow.lines.length).toBeGreaterThan(wide.lines.length);
    for (const layout of [wide, narrow]) {
      const width = layout === wide ? 800 : 260;
      for (const line of layout.lines) {
        for (const item of line) expect(item.x + FRAME.legendSwatch + 4 + estimateTextWidth(item.text, FRAME.legendFontSize)).toBeLessThanOrEqual(width + 0.001);
      }
    }
    expect(wide.height).toBe(FRAME.legendGap + (wide.lines.length + 1) * FRAME.legendLineHeight);
    const plan = planVisualExport(rich, { format: 'pdf', layout: 'detailed' });
    expect(holidayLegendText(plan.holidays, plan.pages[0].days, 800)).toBe('Jours fériés : 01/05 Fête du travail');
    expect(holidayLegendText(plan.holidays, ['2026-05-04'], 800)).toBeNull();
  });
});

describe('Garde-fou PNG', () => {
  it('accepte une petite fenêtre en rendu net (×2) et refuse un assemblage hors limites', () => {
    const small = planVisualExport(snapshot('2026-03-02', '2026-03-06', [{ name: 'A', members: 10 }]), { format: 'png' });
    expect(small.issue).toBeNull();
    expect(small.png?.scale).toBe(2);
    expect(small.pages).toHaveLength(1);

    const huge = planVisualExport(snapshot('2026-01-01', '2026-12-31', [{ name: 'A', members: 200 }]), { format: 'png' });
    expect(huge.png?.scale).toBeNull();
    expect(huge.issue?.code).toBe('png_too_large');
    expect(huge.issue?.message).toContain('Choisissez le PDF');
    const size = huge.png!;
    expect(size.width > PNG_MAX_AXIS || size.height > PNG_MAX_AXIS || size.width * size.height > PNG_MAX_PIXELS).toBe(true);
  });

  it('réduit l’échelle quand le rendu ×2 dépasserait les limites', () => {
    const quarter = planVisualExport(snapshot('2026-01-01', '2026-05-31', [{ name: 'A', members: 30 }]), { format: 'png' });
    expect(quarter.png?.scale).not.toBe(2);
    expect(quarter.png?.scale).not.toBeNull();
    expect(Math.ceil(quarter.png!.width * quarter.png!.scale!)).toBeLessThanOrEqual(PNG_MAX_AXIS);
  });
});

describe('Presets de période', () => {
  it('calcule mois, trimestre et semestre depuis la date de début', () => {
    const presets = exportPresets('2026-03-15', '2026-03-20');
    const byId = Object.fromEntries(presets.map((p) => [p.id, p]));
    expect(byId.displayed).toMatchObject({ start: '2026-03-15', end: '2026-03-20' });
    expect(byId.month).toMatchObject({ start: '2026-03-01', end: '2026-03-31' });
    expect(byId.quarter).toMatchObject({ start: '2026-01-01', end: '2026-03-31' });
    expect(byId.half).toMatchObject({ start: '2026-01-01', end: '2026-06-30' });
  });

  it('gère le second semestre, décembre et une année bissextile', () => {
    const august = Object.fromEntries(exportPresets('2026-08-10', '2026-08-10').map((p) => [p.id, p]));
    expect(august.quarter).toMatchObject({ start: '2026-07-01', end: '2026-09-30' });
    expect(august.half).toMatchObject({ start: '2026-07-01', end: '2026-12-31' });

    const december = Object.fromEntries(exportPresets('2026-12-31', '2026-12-31').map((p) => [p.id, p]));
    expect(december.month).toMatchObject({ start: '2026-12-01', end: '2026-12-31' });

    const february = Object.fromEntries(exportPresets('2024-02-10', '2024-02-10').map((p) => [p.id, p]));
    expect(february.month).toMatchObject({ start: '2024-02-01', end: '2024-02-29' });
  });
});

describe('Message de refus PNG : la limite réellement franchie est nommée', () => {
  it('cite le plafond de mégapixels quand les deux axes restent sous 8192 px', () => {
    // ≈ 350 personnes sur 186 jours : largeur et hauteur conformes, volume hors limites.
    const volume = planVisualExport(snapshot('2026-01-01', '2026-07-05', [{ name: 'A', members: 350 }]), { format: 'png' });
    expect(volume.png?.scale).toBeNull();
    expect(volume.issue?.code).toBe('png_too_large');
    expect(volume.png!.width).toBeLessThanOrEqual(PNG_MAX_AXIS);
    expect(volume.png!.height).toBeLessThanOrEqual(PNG_MAX_AXIS);
    expect(volume.png!.width * volume.png!.height).toBeGreaterThan(PNG_MAX_PIXELS);
    expect(volume.issue?.message).toContain('mégapixels');
    expect(volume.issue?.message).not.toContain('par côté');
  });

  it('cite la limite de 8192 pixels par côté quand un axe déborde', () => {
    const axis = planVisualExport(snapshot('2026-01-01', '2026-12-31', [{ name: 'A', members: 200 }]), { format: 'png' });
    expect(axis.png?.scale).toBeNull();
    expect(axis.issue?.code).toBe('png_too_large');
    expect(axis.png!.width).toBeGreaterThan(PNG_MAX_AXIS);
    expect(axis.issue?.message).toContain('pixels par côté');
    expect(axis.issue?.message).not.toContain('mégapixels');
  });
});
