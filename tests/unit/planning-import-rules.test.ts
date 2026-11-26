import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { diffDays, isoWeekday } from '@/lib/dates';
import type { ExcelCell, ExcelSheet } from '@/server/domain/excel-reconciliation';
import {
  localLoginFor,
  planPlanningImport,
  readPlanningGrid,
  type Half,
  type PlanningLeave,
  type PlanningMapping,
  type PlanningUser,
} from '@/server/domain/planning-import';
import { readExcelWorkbook } from '@/server/services/excel-workbook';
import { buildSaugeWorkbook, type SaugeLeave } from '@/server/services/export-sauge-xlsx';

// Janvier 2030 : le 1er est un mardi ; les 5-6 et 12-13 sont des week-ends.
const RED = 'AA0011';
const GREY = 'D9D9D9';
const MONTH_NAMES = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];
const pad = (value: number) => String(value).padStart(2, '0');
const weekend = (date: string) => isoWeekday(date) >= 6;
const weekdays = (_key: string, _userId: string | null, date: string) => !weekend(date);

/** Une feuille au format SAUGE : un bloc par mois, une ligne par personne et par entrée de `people`. */
function sheetOf(year: number, months: number[], people: Array<[string, (date: string, half: Half) => ExcelCell]>): ExcelSheet {
  const rows: ExcelCell[][] = [];
  for (const month of months) {
    const first = `${year}-${pad(month)}-01`;
    const days = diffDays(first, month === 12 ? `${year + 1}-01-01` : `${year}-${pad(month + 1)}-01`);
    rows.push([{ text: `${MONTH_NAMES[month - 1]} ${year}` }, ...Array.from({ length: days }, (_, index) => [{ text: String(index + 1) }, { text: '' }]).flat()]);
    for (const [name, at] of people) {
      const row: ExcelCell[] = [{ text: name }];
      for (let day = 1; day <= days; day++) {
        const date = `${year}-${pad(month)}-${pad(day)}`;
        row.push(at(date, 0), at(date, 1));
      }
      rows.push(row);
    }
  }
  return { name: String(year), rows };
}

/** Rouge = absent ; week-end gris vide ; sinon l'affectation « M ». */
const absentOn = (halves: string[], marks: Record<string, string> = {}) => {
  const absent = new Set(halves);
  return (date: string, half: Half): ExcelCell => {
    const key = `${date}|${half}`;
    if (marks[key] !== undefined) return { text: marks[key] };
    if (absent.has(key)) return { text: '', color: RED };
    return weekend(date) ? { text: '', color: GREY } : { text: 'M' };
  };
};
const fullDays = (...dates: string[]) => dates.flatMap((date) => [`${date}|0`, `${date}|1`]);

const mapping = (over: Partial<PlanningMapping> = {}): PlanningMapping => ({
  from: '2030-01-01', to: '2030-01-31', absenceColors: [RED], codeTypes: { MAL: 'type-mal' },
  defaultLeaveTypeId: 'type-cp', createMissing: true, excluded: [], ...over,
});
function plan(sheet: ExcelSheet, { users = [], leaves = [], over = {} }: { users?: PlanningUser[]; leaves?: PlanningLeave[]; over?: Partial<PlanningMapping> } = {}) {
  return planPlanningImport({ grid: readPlanningGrid(sheet), mapping: mapping(over), users, leaves, takenEmails: new Set(), worked: weekdays });
}
const spans = (requests: Array<{ startDate: string; startPart: string; endDate: string; endPart: string; halves: number }>) =>
  requests.map(({ startDate, startPart, endDate, endPart, halves }) => `${startDate} ${startPart} → ${endDate} ${endPart} (${halves})`);

describe('import du planning : regroupement des demi-journées', () => {
  it('donne à chaque absence ses vraies parties de journée', () => {
    const sheet = sheetOf(2030, [1], [['Alice', absentOn([
      ...fullDays('2030-01-02'),
      '2030-01-03|1', ...fullDays('2030-01-04'), '2030-01-07|0',
      '2030-01-08|0',
      '2030-01-09|1',
      ...fullDays('2030-01-14', '2030-01-15'),
    ])]]);
    expect(spans(plan(sheet).requests)).toEqual([
      '2030-01-02 FULL → 2030-01-02 FULL (2)',
      '2030-01-03 AFTERNOON → 2030-01-07 MORNING (4)',
      '2030-01-08 MORNING → 2030-01-08 MORNING (1)',
      '2030-01-09 AFTERNOON → 2030-01-09 AFTERNOON (1)',
      '2030-01-14 FULL → 2030-01-15 FULL (4)',
    ]);
  });

  it('enjambe un week-end vide mais coupe sur une affectation écrite un jour non travaillé', () => {
    const bridged = sheetOf(2030, [1], [['Alice', absentOn(fullDays('2030-01-04', '2030-01-07'))]]);
    expect(spans(plan(bridged).requests)).toEqual(['2030-01-04 FULL → 2030-01-07 FULL (4)']);
    const worked = sheetOf(2030, [1], [['Alice', absentOn(fullDays('2030-01-04', '2030-01-07'), { '2030-01-05|0': 'M' })]]);
    expect(spans(plan(worked).requests)).toEqual(['2030-01-04 FULL → 2030-01-04 FULL (2)', '2030-01-07 FULL → 2030-01-07 FULL (2)']);
  });

  it('change de demande quand le code d’absence change et ignore les absences des jours non travaillés', () => {
    const sheet = sheetOf(2030, [1], [['Alice', absentOn([...fullDays('2030-01-02', '2030-01-05')], { '2030-01-03|0': 'MAL', '2030-01-03|1': 'mal' })]]);
    const result = plan(sheet);
    expect(result.requests.map((request) => [request.startDate, request.endDate, request.leaveTypeId])).toEqual([
      ['2030-01-02', '2030-01-02', 'type-cp'], ['2030-01-03', '2030-01-03', 'type-mal'],
    ]);
    expect(result.people[0]).toMatchObject({ absentHalves: 6, nonWorkedIgnored: 2 });
  });

  it('s’arrête sur une demi-journée déjà occupée dans Tempo, sans jamais la chevaucher', () => {
    const users: PlanningUser[] = [{ id: 'u1', email: 'alice@example.invalid', firstName: 'Alice', lastName: 'Martin', displayName: null }];
    const leaves: PlanningLeave[] = [{ userId: 'u1', startDate: '2030-01-03', endDate: '2030-01-03', startPart: 'AFTERNOON', endPart: 'AFTERNOON' }];
    const sheet = sheetOf(2030, [1], [['Alice', absentOn(fullDays('2030-01-02', '2030-01-03', '2030-01-04'))]]);
    const result = plan(sheet, { users, leaves });
    expect(spans(result.requests)).toEqual(['2030-01-02 FULL → 2030-01-03 MORNING (3)', '2030-01-04 FULL → 2030-01-04 FULL (2)']);
    expect(result.totals).toMatchObject({ alreadyInTempo: 1, tempoOnly: 0 });

    // Présente dans le planning mais absente dans Tempo : comptée, jamais modifiée.
    const present = sheetOf(2030, [1], [['Alice', absentOn(fullDays('2030-01-02', '2030-01-04'))]]);
    const second = plan(present, { users, leaves });
    expect(spans(second.requests)).toEqual(['2030-01-02 FULL → 2030-01-02 FULL (2)', '2030-01-04 FULL → 2030-01-04 FULL (2)']);
    expect(second.totals).toMatchObject({ alreadyInTempo: 0, tempoOnly: 1 });
  });

  it('rejouer le même planning ne crée plus rien', () => {
    const sheet = sheetOf(2030, [1], [['Alice', absentOn([...fullDays('2030-01-02'), '2030-01-03|1', '2030-01-07|0', '2030-01-09|1'])]]);
    const first = plan(sheet);
    expect(first.requests).toHaveLength(4);
    const users: PlanningUser[] = [{ id: 'n1', email: 'alice@tempo.local', firstName: 'Alice', lastName: '', displayName: 'Alice' }];
    const leaves = first.requests.map(({ startDate, endDate, startPart, endPart }) => ({ userId: 'n1', startDate, endDate, startPart, endPart }));
    const again = plan(sheet, { users, leaves });
    expect(again.people[0].decision).toEqual({ kind: 'existing', userId: 'n1' });
    expect(again.requests).toEqual([]);
    expect(again.totals.alreadyInTempo).toBe(first.totals.halves);
  });
});

describe('import du planning : personnes et lignes en double', () => {
  it('retrouve un compte créé par un import précédent (prénom = nom affiché, sans nom de famille)', () => {
    const users: PlanningUser[] = [{ id: 'n1', email: 'alice.martin@tempo.local', firstName: 'Alice Martin', lastName: '', displayName: 'Alice Martin' }];
    const result = plan(sheetOf(2030, [1], [['Alice  Martin', absentOn([])]]), { users });
    expect(result.people[0].decision).toEqual({ kind: 'existing', userId: 'n1' });
  });

  it('ne devine jamais entre deux comptes ni ne donne deux lignes au même compte', () => {
    const users: PlanningUser[] = [
      { id: 'u1', email: 'alice.martin@example.invalid', firstName: 'Alice', lastName: 'Martin', displayName: null },
      { id: 'u2', email: 'alice.durand@example.invalid', firstName: 'Alice', lastName: 'Durand', displayName: null },
    ];
    const result = plan(sheetOf(2030, [1], [['Alice', absentOn([])], ['Alice Martin', absentOn([])], ['Martin Alice', absentOn([])]]), { users });
    expect(result.people.map((person) => person.decision)).toEqual([
      { kind: 'ambiguous', candidates: 2 }, { kind: 'existing', userId: 'u1' }, { kind: 'ambiguous', candidates: 1 },
    ]);
    expect(result.issues.filter((issue) => issue.code === 'ambiguous')).toHaveLength(2);
  });

  it('une contradiction entre deux lignes de la même personne rend la demi-journée incertaine, dans les deux ordres', () => {
    for (const order of [0, 1]) {
      const lines: Array<[string, (date: string, half: Half) => ExcelCell]> = [
        ['Alice', absentOn(['2030-01-02|0'])], ['Alice', absentOn([])],
      ];
      if (order) lines.reverse();
      const result = plan(sheetOf(2030, [1], lines));
      expect(result.requests).toEqual([]);
      expect(result.people[0]).toMatchObject({ uncertain: 1, rows: [2, 3] });
      expect(result.issues.map((issue) => issue.code)).toEqual(['contradiction']);
    }
    const twice = plan(sheetOf(2030, [1], [['Alice', absentOn(['2030-01-02|0'])], ['Alice', absentOn(['2030-01-02|0'])]]));
    expect(spans(twice.requests)).toEqual(['2030-01-02 MORNING → 2030-01-02 MORNING (1)']);
    expect(twice.people[0]).toMatchObject({ absentHalves: 1, uncertain: 0 });
  });

  it('fabrique des identifiants locaux lisibles et libres', () => {
    expect(localLoginFor('Jean-Pierre  D’Arc', new Set())).toBe('jean.pierre.d.arc@tempo.local');
    expect(localLoginFor('Élodie', new Set(['elodie@tempo.local']))).toBe('elodie.2@tempo.local');
    expect(localLoginFor('Élodie', new Set(['elodie@tempo.local', 'elodie.2@tempo.local']))).toBe('elodie.3@tempo.local');
    expect(localLoginFor('—', new Set())).toBe('personne@tempo.local');
    expect(localLoginFor(`${'a'.repeat(47)} bcd`, new Set())).toBe(`${'a'.repeat(47)}@tempo.local`);
  });
});

describe('import du planning : aller-retour par l’export SAUGE de Tempo', () => {
  it('relit les absences exportées à l’identique, puis ne recrée rien', async () => {
    const users = [
      { id: 'u1', firstName: 'Alice', lastName: 'Martin', avatarColor: '#AA0011' },
      { id: 'u2', firstName: 'Bruno', lastName: 'Petit', avatarColor: '#00B050' },
    ];
    const leaves: SaugeLeave[] = [
      { userId: 'u1', startDate: '2030-01-08', endDate: '2030-01-08', startPart: 'MORNING', endPart: 'MORNING' },
      { userId: 'u1', startDate: '2030-01-30', endDate: '2030-02-04', startPart: 'AFTERNOON', endPart: 'MORNING' },
      { userId: 'u1', startDate: '2030-03-04', endDate: '2030-03-08', startPart: 'FULL', endPart: 'FULL' },
      { userId: 'u2', startDate: '2030-01-07', endDate: '2030-01-07', startPart: 'FULL', endPart: 'FULL' },
      { userId: 'u2', startDate: '2030-01-09', endDate: '2030-01-10', startPart: 'AFTERNOON', endPart: 'FULL' },
    ];
    const workbook = await buildSaugeWorkbook({ year: 2030, users, leaves });
    const file = new File([(await workbook.xlsx.writeBuffer()) as unknown as ArrayBuffer], 'planning.xlsx');
    const [sheet] = await readExcelWorkbook(file);
    const grid = readPlanningGrid(sheet);
    expect(grid.months).toHaveLength(12);
    expect(grid.people.map((person) => person.name)).toEqual(['Alice', 'Bruno']);

    const settings = mapping({ from: '2030-01-01', to: '2030-12-31', absenceColors: ['AA0011', '00B050'] });
    const first = planPlanningImport({ grid, mapping: settings, users: [], leaves: [], takenEmails: new Set(), worked: weekdays });
    expect(first.people.map((person) => person.decision)).toEqual([{ kind: 'new', email: 'alice@tempo.local' }, { kind: 'new', email: 'bruno@tempo.local' }]);
    const exported = (userId: string) => leaves.filter((leave) => leave.userId === userId).map(({ startDate, startPart, endDate, endPart }) => ({ startDate, startPart, endDate, endPart }));
    const imported = (key: string) => first.requests.filter((request) => request.personKey === key).map(({ startDate, startPart, endDate, endPart }) => ({ startDate, startPart, endDate, endPart }));
    expect(imported('alice')).toEqual(exported('u1'));
    expect(imported('bruno')).toEqual(exported('u2'));
    expect(first.totals).toMatchObject({ requests: 5, uncertain: 0, nonWorkedIgnored: 4 });

    const accounts: PlanningUser[] = [
      { id: 'n1', email: 'alice@tempo.local', firstName: 'Alice', lastName: '', displayName: 'Alice' },
      { id: 'n2', email: 'bruno@tempo.local', firstName: 'Bruno', lastName: '', displayName: 'Bruno' },
    ];
    const created = first.requests.map(({ personKey, startDate, endDate, startPart, endPart }) => ({ userId: personKey === 'alice' ? 'n1' : 'n2', startDate, endDate, startPart, endPart }));
    const again = planPlanningImport({ grid, mapping: settings, users: accounts, leaves: created, takenEmails: new Set(), worked: weekdays });
    expect(again.requests).toEqual([]);
    expect(again.totals).toMatchObject({ alreadyInTempo: first.totals.halves, nonWorkedIgnored: first.totals.nonWorkedIgnored });
  });

  it('refuse un classeur sans aucun bloc mensuel', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Feuille').addRow(['Nom', 'Lundi', 'Mardi']);
    const [sheet] = await readExcelWorkbook(new File([(await workbook.xlsx.writeBuffer()) as unknown as ArrayBuffer], 'autre.xlsx'));
    expect(() => readPlanningGrid(sheet)).toThrow('Aucun bloc mensuel');
  });
});
