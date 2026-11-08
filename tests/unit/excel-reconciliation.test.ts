import { describe, expect, it } from 'vitest';
import { parseExcelCivilDate, reconcileExcel, occupiedHalves, type ExcelCell, type ExcelMapping, type ReconciliationLeave } from '@/server/domain/excel-reconciliation';

const users = [
  { id: 'alice', email: 'alice@example.invalid', firstName: 'Alice', lastName: 'Équipe' },
  { id: 'bob', email: 'bob@example.invalid', firstName: 'Bob', lastName: 'Synthétique' },
];
const cells = (rows: string[][]) => ({ name: 'Synthétique', rows: rows.map((row) => row.map((text) => ({ text }))) });
const mapping: ExcelMapping = { sheet: 0, format: 'list', headerRow: 1, personColumn: 1, startColumn: 2, endColumn: 3,
  startPartColumn: 4, endPartColumn: 5, firstDateColumn: 2, absenceMarkers: 'CP;ABS', absenceColors: ['AA0011'],
  from: '2030-01-07', to: '2030-01-11', includeWeekends: false };
const leave: ReconciliationLeave = { userId: 'alice', startDate: '2030-01-08', endDate: '2030-01-09', startPart: 'AFTERNOON', endPart: 'MORNING' };

describe('rapprochement Excel pur', () => {
  it.each([
    [{ text: '08/01/2030' }, '2030-01-08'], [{ text: '2030-01-08' }, '2030-01-08'],
    [{ text: '31/02/2030' }, null], [{ text: '08/01/30' }, null],
    [{ text: '2028-02-29' }, '2028-02-29'], [{ text: '2030-02-29' }, null],
    [{ text: '99999' }, null], [{ text: '2030-01-08', formula: true }, null],
    [{ text: 'affiché', date: '2030-01-08' }, '2030-01-08'],
  ] satisfies [ExcelCell, string | null][])('lit une date civile explicite %j', (cell, expected) => {
    expect(parseExcelCivilDate(cell)).toBe(expected);
  });

  it('compare les demi-journées, reconnaît les noms normalisés et ignore les personnes hors fichier', () => {
    const sheet = cells([['Personne', 'Début', 'Fin', 'Partie début', 'Partie fin'], ['  ÉQUIPE   Alice ', '08/01/2030', '09/01/2030', 'après-midi', 'matin']]);
    const result = reconcileExcel(sheet, mapping, users, [leave,
      { ...leave, userId: 'bob', startPart: 'FULL', endPart: 'FULL' }]);
    expect(result).toMatchObject({ people: 1, comparedHalves: 10, matchingHalves: 2, excelOnly: 0, tempoOnly: 0, issues: [] });
  });

  it('compare une demi-journée unique et conserve la direction des différences', () => {
    const sheet = cells([['Personne', 'Début', 'Fin', 'Partie début', 'Partie fin'], ['alice@example.invalid', '2030-01-08', '2030-01-08', 'matin', 'matin']]);
    const result = reconcileExcel(sheet, { ...mapping, from: '2030-01-08', to: '2030-01-08' }, users, [{ ...leave, endDate: '2030-01-08', endPart: 'AFTERNOON' }]);
    expect(result.differences).toEqual([
      { name: 'Alice Équipe', date: '2030-01-08', part: 'Matin', source: 'Excel uniquement' },
      { name: 'Alice Équipe', date: '2030-01-08', part: 'Après-midi', source: 'Tempo uniquement' },
    ]);
  });

  it('ne fait aucune correspondance sur un prénom ambigu ou une formule', () => {
    const sheet = cells([['Personne', 'Début', 'Fin'], ['Alice', '2030-01-08', '2030-01-08'], ['Personne étrangère', '2030-01-08', '2030-01-08']]);
    sheet.rows.push([{ text: 'alice@example.invalid', formula: true } as ExcelCell, { text: '2030-01-08' }, { text: '2030-01-08' }]);
    const result = reconcileExcel(sheet, mapping, [...users, { ...users[0], id: 'another-alice', email: 'second@example.invalid', lastName: 'Autre' }], []);
    expect(result.people).toBe(0);
    expect(result.issues).toHaveLength(3);
    expect(result.issues[0].message).toContain('ambigu');
  });

  it.each([
    ['2030-01-08', '2030-01-08', 'matin', 'après-midi'],
    ['2030-01-08', '2030-01-09', 'matin', 'journée'],
    ['2030-01-08', '2030-01-09', 'journée', 'après-midi'],
    ['2030-01-10', '2030-01-08', '', ''],
    ['31/02/2030', '2030-03-01', '', ''],
  ])('exclut toute la personne si une ligne liste est incohérente : %s → %s', (from, to, start, end) => {
    const sheet = cells([['Personne'], ['Alice', '2030-01-08', '2030-01-08', '', ''], ['Alice', from, to, start, end]]);
    const result = reconcileExcel(sheet, mapping, users, [leave]);
    expect(result).toMatchObject({ people: 0, comparedHalves: 0, differences: [] });
    expect(result.issues).toHaveLength(1);
  });

  it('n’interprète ni code inconnu ni formule comme présence dans une grille', () => {
    const sheet = { name: 'Grille', rows: [
      [{ text: 'Personne' }, { text: '2030-01-08' }, { text: '2030-01-09' }, { text: '2030-01-10' }],
      [{ text: 'Alice' }, { text: 'ABS' }, { text: '??' }, { text: 'CP', formula: true }],
    ] };
    const result = reconcileExcel(sheet, { ...mapping, format: 'grid' }, users, [leave]);
    expect(result).toMatchObject({ comparedHalves: 2, matchingHalves: 1, excelOnly: 1, tempoOnly: 0 });
    expect(result.issues).toHaveLength(2);
  });

  it('reconnaît uniquement les couleurs sélectionnées et traite les cellules vides comme présence', () => {
    const sheet = { name: 'Grille', rows: [
      [{ text: 'Personne' }, { text: '2030-01-08' }, { text: '2030-01-09' }],
      [{ text: 'Alice' }, { text: '', color: 'AA0011' }, { text: '', color: 'F0F0F0' }],
    ] };
    const result = reconcileExcel(sheet, { ...mapping, format: 'grid' }, users, []);
    expect(result).toMatchObject({ comparedHalves: 4, excelOnly: 2 });
  });

  it('refuse une grille sans date ou avec deux colonnes pour la même date', () => {
    for (const dates of [['Janvier', 'Février'], ['2030-01-08', '08/01/2030']]) {
      expect(() => reconcileExcel(cells([['Personne', ...dates], ['Alice', 'CP', 'CP']]), { ...mapping, format: 'grid' }, users, [])).toThrow();
    }
  });

  it.each([['ABS', ''], ['', 'ABS'], ['??', 'ABS'], ['ABS', '??']])('exclut durablement les observations contradictoires %j puis %j', (first, second) => {
    const sheet = cells([['Personne', '2030-01-08'], ['Alice', first], ['alice@example.invalid', second], ['Alice', 'ABS']]);
    const result = reconcileExcel(sheet, { ...mapping, format: 'grid' }, users, [leave]);
    expect(result).toMatchObject({ comparedHalves: 0, matchingHalves: 0, excelOnly: 0, tempoOnly: 0, differences: [] });
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it('n’additionne pas deux blocs SAUGE contradictoires pour la même personne et le même mois', () => {
    const sheet = cells([['2030-01-01'], ['Alice', 'ABS', ''], ['2030-01-01'], ['Alice', '', ''], ['2030-01-01'], ['Alice', 'ABS', '']]);
    const result = reconcileExcel(sheet, { ...mapping, format: 'sauge', from: '2030-01-01', to: '2030-01-01' }, users, []);
    expect(result).toMatchObject({ comparedHalves: 1, excelOnly: 0, tempoOnly: 0, differences: [] });
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it('exclut par défaut les week-ends et les inclut explicitement sur demande', () => {
    const sheet = cells([['Personne', '2030-01-12'], ['Alice', 'ABS']]);
    const weekend = { ...mapping, format: 'grid' as const, from: '2030-01-11', to: '2030-01-12' };
    expect(() => reconcileExcel(sheet, weekend, users, [])).toThrow('Aucune date reconnue');
    expect(reconcileExcel(sheet, { ...weekend, includeWeekends: true }, users, []).excelOnly).toBe(2);
  });

  it('borne la période avant tout parcours des cellules', () => {
    expect(() => reconcileExcel(cells([]), { ...mapping, to: '2040-01-01' }, [], [])).toThrow('367 jours');
    expect(() => reconcileExcel(cells([]), { ...mapping, from: '2030-02-30' }, [], [])).toThrow('période valide');
  });

  it('ne décale pas arbitrairement un ancien mois SAUGE enregistré sur la veille', () => {
    expect(() => reconcileExcel(cells([['2029-12-31'], ['Alice']]), { ...mapping, format: 'sauge' }, users, [])).toThrow('Aucun bloc mensuel');
  });

  it('garde les bornes exactes dans le calcul de présence interannuelle', () => {
    const interval = { startDate: '2029-12-31', endDate: '2030-01-02', startPart: 'AFTERNOON', endPart: 'MORNING' };
    expect(occupiedHalves(interval, '2029-12-30')).toEqual([]);
    expect(occupiedHalves(interval, '2029-12-31')).toEqual([1]);
    expect(occupiedHalves(interval, '2030-01-01')).toEqual([0, 1]);
    expect(occupiedHalves(interval, '2030-01-02')).toEqual([0]);
  });
});
