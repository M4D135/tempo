import { describe, expect, it } from 'vitest';
import {
  normalizePersonName,
  normalizeCode,
  readPlanningGrid,
  localLoginFor,
  planPlanningImport,
  planFingerprintInput,
  PlanningImportError,
  type PlanningMapping,
  type PlanningUser,
  type PlanningLeave,
  type Half,
} from '@/server/domain/planning-import';
import type { ExcelCell, ExcelSheet } from '@/server/domain/excel-reconciliation';

// --- Utilitaires de test ---

function cell(text: string, color?: string, formula?: boolean, date?: string): ExcelCell {
  const c: ExcelCell = { text };
  if (color) c.color = color;
  if (formula) c.formula = true;
  if (date) c.date = date;
  return c;
}

function makeSheet(name: string, rows: ExcelCell[][]): ExcelSheet {
  return { name, rows };
}

function defaultMapping(from: string, to: string): PlanningMapping {
  return {
    from,
    to,
    absenceColors: ['FF0000', '00FF00', '0000FF'],
    codeTypes: { 'CP': 'type-cp', 'MAL': 'type-mal', 'RTT': 'type-rtt' },
    defaultLeaveTypeId: 'type-default',
    createMissing: false,
    excluded: [],
  };
}

function defaultWorked(): (personKey: string, userId: string | null, date: string, half: Half) => boolean {
  return (_personKey, _userId, date) => {
    const [y, m, d] = date.split('-').map(Number);
    const day = new Date(y, m - 1, d).getDay();
    return day >= 1 && day <= 5; // Lundi à vendredi
  };
}

function aliceUser(): PlanningUser {
  return { id: 'u-alice', email: 'alice@example.com', firstName: 'Alice', lastName: 'Martin', displayName: null };
}

// --- Tests ---

describe('normalizePersonName', () => {
  it('normalise les espaces et la casse', () => {
    expect(normalizePersonName('  Alice   MARTIN  ')).toBe('alice martin');
  });

  it('conserve les accents', () => {
    expect(normalizePersonName('Chloé')).toBe('chloé');
  });

  it('normalise NFKC', () => {
    expect(normalizePersonName('Ⅷ')).toBe('viii');
  });
});

describe('normalizeCode', () => {
  it('met en majuscules et trim', () => {
    expect(normalizeCode('  cp  ')).toBe('CP');
  });

  it('conserve les accents en majuscule', () => {
    expect(normalizeCode('été')).toBe('ÉTÉ');
  });
});

describe('readPlanningGrid', () => {
  it('lit un en-tête avec une date Excel', () => {
    const rows: ExcelCell[][] = [
      [cell('2030-01-01', undefined, false, '2030-01-01'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    expect(grid.months.length).toBe(1);
    expect(grid.months[0].month).toBe('2030-01-01');
    expect(grid.year).toBe(2030);
  });

  it('lit un en-tête avec « Janvier 2030 »', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    expect(grid.months.length).toBe(1);
    expect(grid.months[0].month).toBe('2030-01-01');
  });

  it('lit un en-tête avec « février » sans année, année dans sheet.name', () => {
    const rows: ExcelCell[][] = [
      [cell('février'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('2030', rows);
    const grid = readPlanningGrid(sheet);
    expect(grid.months.length).toBe(1);
    expect(grid.months[0].month).toBe('2030-02-01');
  });

  it('génère une issue year_missing sans année et sans options.year', () => {
    const rows: ExcelCell[][] = [
      [cell('janvier'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    expect(grid.months.length).toBe(0);
    expect(grid.issues.some(i => i.code === 'year_missing')).toBe(true);
  });

  it('OK avec options.year quand année manquante', () => {
    const rows: ExcelCell[][] = [
      [cell('janvier'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet, { year: 2030 });
    expect(grid.months.length).toBe(1);
    expect(grid.months[0].month).toBe('2030-01-01');
  });

  it('« Avril » comme nom de personne n\'est pas un en-tête si B=1 mais D≠2', () => {
    const rows: ExcelCell[][] = [
      [cell('Avril'), cell('1'), cell(''), cell('X'), cell(''), cell('3')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('2030', rows);
    // D = 'X' ≠ '2' : la ligne « Avril » n'est pas un en-tête, aucun bloc mensuel.
    expect(() => readPlanningGrid(sheet)).toThrow(PlanningImportError);
  });

  it('ligne « Total » sans lettre est ignorée', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell(''), cell('')],
      [cell('12'), cell(''), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    expect(grid.people.length).toBe(1);
    expect(grid.people[0].name).toBe('Alice');
  });

  it('nom en formule → issue formula_name', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('[Formule]', undefined, true), cell(''), cell(''), cell(''), cell(''), cell('')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    expect(grid.issues.some(i => i.code === 'formula_name')).toBe(true);
    expect(grid.people.length).toBe(1);
  });

  it('layout_mismatch quand les jours sont sur une colonne chacun', () => {
    // Jours sur une seule colonne : B=1, C=2, D=3... au lieu de B=1, C='', D=2
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell('2'), cell('3')],
      [cell('Alice'), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    // B='1', D='3' → D≠'2' → pas un en-tête valide
    // Donc aucun mois → erreur
    expect(() => readPlanningGrid(sheet)).toThrow(PlanningImportError);
  });

  it('layout_mismatch : le mois mal construit est écarté, les autres sont lus', () => {
    // En-tête valide (B=1, D=2) mais le jour 3 (index 1+(3-1)*2 = 5) porte « X ».
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('X'), cell('')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell(''), cell(''), cell('')],
      [cell('Février 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3'), cell('')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell(''), cell(''), cell('')],
    ];
    const grid = readPlanningGrid(makeSheet('Planning', rows));
    expect(grid.issues.some(i => i.code === 'layout_mismatch')).toBe(true);
    expect(grid.months.map((month) => month.month)).toEqual(['2030-02-01']);
  });

  it('layout_mismatch sur tous les mois : refus qui dit ce qui ne va pas', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('X'), cell('')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell(''), cell(''), cell('')],
    ];
    expect(() => readPlanningGrid(makeSheet('Planning', rows))).toThrow('deux colonnes');
  });

  it('compte les codes et couleurs', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('Alice'), cell('CP', 'FF0000'), cell(''), cell('MAL'), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    expect(grid.codes.some(c => c.code === 'CP' && c.count === 1)).toBe(true);
    expect(grid.codes.some(c => c.code === 'MAL' && c.count === 1)).toBe(true);
    expect(grid.colors.some(c => c.color === 'FF0000' && c.count === 1)).toBe(true);
  });

  it('weekendCount compté correctement', () => {
    // Janvier 2030 : le 1er est un mardi. Samedi = 5, dimanche = 6
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3'), cell(''), cell('4'), cell(''), cell('5'), cell(''), cell('6'), cell(''), cell('7')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell(''), cell(''), cell(''), cell(''), cell(''), cell('', 'FF0000'), cell('', 'FF0000'), cell('', 'FF0000'), cell('', 'FF0000'), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const ff = grid.colors.find(c => c.color === 'FF0000');
    expect(ff).toBeDefined();
    // Samedi 5 et dimanche 6 → 4 demi-journées (matin+après-midi de chaque)
    expect(ff!.weekendCount).toBe(4);
  });
});

describe('localLoginFor', () => {
  it('génère un identifiant sans accents', () => {
    const result = localLoginFor('Chloé', new Set());
    expect(result).toBe('chloe@tempo.local');
  });

  it('ajoute .2 pour les doublons', () => {
    const taken = new Set(['chloe@tempo.local']);
    const result = localLoginFor('Chloé', taken);
    expect(result).toBe('chloe.2@tempo.local');
  });

  it('base vide → personne', () => {
    const result = localLoginFor('!!!', new Set());
    expect(result).toBe('personne@tempo.local');
  });

  it('tronque à 48 caractères', () => {
    const longName = 'a'.repeat(60);
    const result = localLoginFor(longName, new Set());
    const base = result.split('@')[0];
    expect(base.length).toBeLessThanOrEqual(48);
  });
});

describe('planPlanningImport', () => {
  it('identification par prénom', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('Alice'), cell('CP'), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2030-01-03');
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(plan.people[0].decision.kind).toBe('existing');
    expect((plan.people[0].decision as { userId: string }).userId).toBe('u-alice');
  });

  it('identification par « Prénom Nom »', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('Alice Martin'), cell('CP'), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2030-01-03');
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(plan.people[0].decision.kind).toBe('existing');
  });

  it('identification par email', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('alice@example.com'), cell('CP'), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2030-01-03');
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(plan.people[0].decision.kind).toBe('existing');
  });

  it('ambiguïté : deux comptes « Alice »', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('Alice'), cell('CP'), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2030-01-03');
    const alice1: PlanningUser = { id: 'u-alice1', email: 'alice1@example.com', firstName: 'Alice', lastName: 'Martin', displayName: null };
    const alice2: PlanningUser = { id: 'u-alice2', email: 'alice2@example.com', firstName: 'Alice', lastName: 'Durand', displayName: null };
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [alice1, alice2],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(plan.people[0].decision.kind).toBe('ambiguous');
    expect((plan.people[0].decision as { candidates: number }).candidates).toBe(2);
  });

  it('deux lignes qui visent le même compte → ambiguous', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('Alice'), cell('CP'), cell(''), cell(''), cell(''), cell('')],
      [cell('Alice Martin'), cell(''), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2030-01-03');
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    // La première est existing, la seconde est ambiguous
    expect(plan.people[0].decision.kind).toBe('existing');
    expect(plan.people[1].decision.kind).toBe('ambiguous');
  });

  it('personne inconnue sans createMissing → unknown', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('Inconnu'), cell('CP'), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2030-01-03');
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(plan.people[0].decision.kind).toBe('unknown');
  });

  it('personne inconnue avec createMissing → new', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('Inconnu'), cell('CP'), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2030-01-03');
    mapping.createMissing = true;
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(plan.people[0].decision.kind).toBe('new');
  });

  it('exclusion', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3')],
      [cell('Alice'), cell('CP'), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2030-01-03');
    mapping.excluded = ['alice'];
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(plan.people[0].decision.kind).toBe('excluded');
  });

  it('regroupement lundi→vendredi = une demande FULL/FULL de 10 demi-journées', () => {
    // Janvier 2030 : lundi 7, mardi 8, mercredi 9, jeudi 10, vendredi 11
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3'), cell(''), cell('4'), cell(''), cell('5'), cell(''), cell('6'), cell(''), cell('7'), cell(''), cell('8'), cell(''), cell('9'), cell(''), cell('10'), cell(''), cell('11'), cell('')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell(''), cell(''), cell(''), cell(''), cell(''), cell(''), cell(''), cell(''), cell(''), cell('CP'), cell('CP'), cell('CP'), cell('CP'), cell('CP'), cell('CP'), cell('CP'), cell('CP'), cell('CP'), cell('CP')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-07', '2030-01-11');
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(plan.requests.length).toBe(1);
    expect(plan.requests[0].startPart).toBe('FULL');
    expect(plan.requests[0].endPart).toBe('FULL');
    expect(plan.requests[0].halves).toBe(10);
  });

  it('vendredi + lundi suivant = une seule demande (pont du week-end)', () => {
    // Vendredi 4 janvier 2030, lundi 7 janvier 2030
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3'), cell(''), cell('4'), cell(''), cell('5'), cell(''), cell('6'), cell(''), cell('7'), cell('')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell(''), cell(''), cell(''), cell('CP'), cell('CP'), cell(''), cell(''), cell(''), cell(''), cell('CP'), cell('CP')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-04', '2030-01-07');
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(plan.requests.length).toBe(1);
    expect(plan.requests[0].startDate).toBe('2030-01-04');
    expect(plan.requests[0].endDate).toBe('2030-01-07');
  });

  it('mercredi après-midi + jeudi matin = AFTERNOON→MORNING', () => {
    // Mercredi 2 janvier 2030 (après-midi), Jeudi 3 janvier 2030 (matin)
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3'), cell('')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell('CP'), cell('CP'), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-02', '2030-01-03');
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(plan.requests.length).toBe(1);
    expect(plan.requests[0].startPart).toBe('AFTERNOON');
    expect(plan.requests[0].endPart).toBe('MORNING');
  });

  it('matin seul = MORNING/MORNING', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell('')],
      [cell('Alice'), cell('CP'), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2030-01-02');
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(plan.requests.length).toBe(1);
    expect(plan.requests[0].startPart).toBe('MORNING');
    expect(plan.requests[0].endPart).toBe('MORNING');
  });

  it('absence déjà dans Tempo : alreadyInTempo compté', () => {
    // Mardi 1er janvier 2030 déjà en absence dans Tempo
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell('')],
      [cell('Alice'), cell('CP'), cell('CP'), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2030-01-02');
    const existingLeave: PlanningLeave = {
      userId: 'u-alice',
      startDate: '2030-01-01',
      endDate: '2030-01-01',
      startPart: 'FULL',
      endPart: 'FULL',
    };
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [existingLeave],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(plan.people[0].alreadyInTempo).toBe(2);
  });

  it('tempoOnly compté quand la grille dit présent mais Tempo a une absence', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell('')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2030-01-02');
    const existingLeave: PlanningLeave = {
      userId: 'u-alice',
      startDate: '2030-01-01',
      endDate: '2030-01-01',
      startPart: 'FULL',
      endPart: 'FULL',
    };
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [existingLeave],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(plan.people[0].tempoOnly).toBe(2);
  });

  it('formule dans une cellule → incertaine + issue', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell('')],
      [cell('Alice'), cell('[Formule]', undefined, true), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2030-01-02');
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(plan.people[0].uncertain).toBe(1);
    expect(plan.issues.some(i => i.code === 'formula')).toBe(true);
  });

  it('contradiction entre deux lignes de la même personne', () => {
    // Deux lignes pour Alice avec des états différents sur la même demi-journée
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell('')],
      [cell('Alice'), cell('CP'), cell(''), cell(''), cell('')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2030-01-02');
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    // La première ligne dit CP (absent), la seconde dit présent → contradiction
    expect(plan.people[0].uncertain).toBe(1);
    expect(plan.issues.some(i => i.code === 'contradiction')).toBe(true);
  });

  it('période hors [from, to] ignorée', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell(''), cell('3'), cell('')],
      [cell('Alice'), cell('CP'), cell('CP'), cell('CP'), cell('CP'), cell('CP'), cell('CP')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-02', '2030-01-02');
    const plan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    // Seule la journée du 2 est dans la période
    expect(plan.requests.length).toBe(1);
    expect(plan.requests[0].startDate).toBe('2030-01-02');
    expect(plan.requests[0].endDate).toBe('2030-01-02');
  });

  it('période de plus de 367 jours refusée', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell('')],
      [cell('Alice'), cell(''), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2031-01-03');
    expect(() => planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    })).toThrow(PlanningImportError);
  });

  it('idempotence : rejouer avec les demandes du premier plan → 0 demande', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell('')],
      [cell('Alice'), cell('CP'), cell('CP'), cell('CP'), cell('CP')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2030-01-02');
    const firstPlan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(firstPlan.requests.length).toBe(1);

    // Rejouer avec les absences du premier plan
    const secondPlan = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: firstPlan.requests.map(r => ({
        userId: 'u-alice',
        startDate: r.startDate,
        endDate: r.endDate,
        startPart: r.startPart,
        endPart: r.endPart,
      })),
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(secondPlan.requests.length).toBe(0);
    expect(secondPlan.people[0].alreadyInTempo).toBe(4);
  });

  it('planFingerprintInput identique pour deux appels identiques', () => {
    const rows: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell('')],
      [cell('Alice'), cell('CP'), cell(''), cell(''), cell('')],
    ];
    const sheet = makeSheet('Planning', rows);
    const grid = readPlanningGrid(sheet);
    const mapping = defaultMapping('2030-01-01', '2030-01-02');
    const plan1 = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    const plan2 = planPlanningImport({
      grid,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    expect(planFingerprintInput(plan1)).toBe(planFingerprintInput(plan2));
  });

  it('planFingerprintInput différent si une couleur d\'absence change', () => {
    const rows1: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell('')],
      [cell('Alice'), cell('', 'FF0000'), cell(''), cell(''), cell('')],
    ];
    const rows2: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell('')],
      [cell('Alice'), cell('', '00FF00'), cell(''), cell(''), cell('')],
    ];
    const grid1 = readPlanningGrid(makeSheet('Planning', rows1));
    const grid2 = readPlanningGrid(makeSheet('Planning', rows2));
    const mapping = defaultMapping('2030-01-01', '2030-01-02');
    const plan1 = planPlanningImport({
      grid: grid1,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    const plan2 = planPlanningImport({
      grid: grid2,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    // Deux couleurs d'absence reconnues donnent le même plan, donc la même empreinte.
    expect(planFingerprintInput(plan2)).toBe(planFingerprintInput(plan1));
    // Une couleur non reconnue change le plan, donc l'empreinte.
    const rows3: ExcelCell[][] = [
      [cell('Janvier 2030'), cell('1'), cell(''), cell('2'), cell('')],
      [cell('Alice'), cell('', 'FFFFFF'), cell(''), cell(''), cell('')],
    ];
    const grid3 = readPlanningGrid(makeSheet('Planning', rows3));
    const plan3 = planPlanningImport({
      grid: grid3,
      mapping,
      users: [aliceUser()],
      leaves: [],
      takenEmails: new Set(),
      worked: defaultWorked(),
    });
    // FFFFFF n'est pas dans absenceColors → présent → pas de demande
    expect(planFingerprintInput(plan1)).not.toBe(planFingerprintInput(plan3));
  });
});
