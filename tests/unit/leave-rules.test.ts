import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LEAVE_RULES,
  LeaveRulesError,
  applyLeaveRulesInput,
  leaveRulesChanged,
  parseLeaveRules,
  subjectIsDefined,
  validateLeaveRulesInput,
  type LeaveRulesInput,
} from '@/server/domain/leave-rules';

const JANUARY = '2026-01-01T00:00:00.000Z';
const FEBRUARY = '2026-02-01T00:00:00.000Z';

function expectCode(fn: () => unknown, code: string) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(LeaveRulesError);
  expect((caught as LeaveRulesError).code).toBe(code);
}

function input(overrides: Partial<LeaveRulesInput> = {}): LeaveRulesInput {
  return {
    sickCarryover: { regime: 'NOT_DEFINED', reference: null },
    splitting: { regime: 'NOT_DEFINED', reference: null },
    departureOrder: { regime: 'NOT_DEFINED', reference: null },
    dayUnit: 'UNKNOWN',
    ...overrides,
  };
}

const stored = {
  leaveRules: {
    sickCarryover: { regime: 'AGREEMENT', reference: 'Accord', validatedById: 'a', validatedAt: JANUARY },
    dayUnit: 'OUVRABLES',
    dayUnitValidatedById: 'a',
    dayUnitValidatedAt: JANUARY,
  },
};

describe('règles de congés : lecture défensive', () => {
  it('retombe sur « non défini » pour tout réglage absent, inconnu ou incomplet', () => {
    expect(parseLeaveRules(null)).toEqual(DEFAULT_LEAVE_RULES);
    expect(parseLeaveRules([])).toEqual(DEFAULT_LEAVE_RULES);
    expect(parseLeaveRules({ leaveRules: 'AGREEMENT' })).toEqual(DEFAULT_LEAVE_RULES);
    expect(parseLeaveRules({ leaveRules: { sickCarryover: { regime: 'BAD' } } })).toEqual(DEFAULT_LEAVE_RULES);
    expect(parseLeaveRules({ leaveRules: { dayUnit: 'JOURS' } })).toEqual(DEFAULT_LEAVE_RULES);
    // Un accord sans référence lisible n’est pas un choix exploitable.
    expect(parseLeaveRules({ leaveRules: { sickCarryover: { regime: 'AGREEMENT' } } })).toEqual(DEFAULT_LEAVE_RULES);
    expect(parseLeaveRules({ leaveRules: { sickCarryover: { regime: 'AGREEMENT', reference: 'x'.repeat(301) } } })).toEqual(DEFAULT_LEAVE_RULES);
    // Une unité inconnue ne garde jamais de validateur.
    expect(parseLeaveRules({ leaveRules: { dayUnit: 'UNKNOWN', dayUnitValidatedById: 'a', dayUnitValidatedAt: JANUARY } })).toEqual(DEFAULT_LEAVE_RULES);
  });

  it('relit un réglage enregistré, référence normalisée', () => {
    expect(parseLeaveRules(stored)).toEqual({
      ...DEFAULT_LEAVE_RULES,
      sickCarryover: { regime: 'AGREEMENT', reference: 'Accord', validatedById: 'a', validatedAt: JANUARY },
      dayUnit: 'OUVRABLES',
      dayUnitValidatedById: 'a',
      dayUnitValidatedAt: JANUARY,
    });
    expect(parseLeaveRules({ leaveRules: { splitting: { regime: 'LEGAL_DEFAULT', reference: '  Code du travail  ' } } }).splitting)
      .toEqual({ regime: 'LEGAL_DEFAULT', reference: 'Code du travail', validatedById: null, validatedAt: null });
  });
});

describe('règles de congés : validation de la saisie', () => {
  it('signale chaque saisie invalide par un code précis', () => {
    expectCode(() => validateLeaveRulesInput(input({ sickCarryover: { regime: 'BAD' as 'AGREEMENT', reference: null } })), 'invalid_regime');
    expectCode(() => validateLeaveRulesInput({ ...input(), splitting: undefined }), 'invalid_regime');
    expectCode(() => validateLeaveRulesInput(input({ dayUnit: 'JOURS' as 'UNKNOWN' })), 'invalid_day_unit');
    expectCode(() => validateLeaveRulesInput(null), 'invalid_day_unit');
    expectCode(() => validateLeaveRulesInput(input({ sickCarryover: { regime: 'AGREEMENT', reference: null } })), 'reference_required');
    expectCode(() => validateLeaveRulesInput(input({ sickCarryover: { regime: 'AGREEMENT', reference: '   ' } })), 'reference_required');
    expectCode(() => validateLeaveRulesInput(input({ departureOrder: { regime: 'LEGAL_DEFAULT', reference: 'x'.repeat(301) } })), 'reference_too_long');
  });

  it('normalise les références et ignore celle d’un sujet non défini', () => {
    expect(validateLeaveRulesInput(input({ sickCarryover: { regime: 'LEGAL_DEFAULT', reference: '  texte  ' } })))
      .toEqual(input({ sickCarryover: { regime: 'LEGAL_DEFAULT', reference: 'texte' } }));
    expect(validateLeaveRulesInput(input({ splitting: { regime: 'LEGAL_DEFAULT', reference: '' } })).splitting).toEqual({ regime: 'LEGAL_DEFAULT', reference: null });
    expect(validateLeaveRulesInput(input({ splitting: { regime: 'NOT_DEFINED', reference: 'x'.repeat(400) } })).splitting).toEqual({ regime: 'NOT_DEFINED', reference: null });
    expect(validateLeaveRulesInput(input({ departureOrder: { regime: 'AGREEMENT', reference: 'x'.repeat(300) } })).departureOrder.reference).toHaveLength(300);
  });

  it('ne lit jamais de validateur ni de date depuis la saisie', () => {
    const forged = { ...input(), sickCarryover: { regime: 'AGREEMENT', reference: 'Accord', validatedById: 'client', validatedAt: '1999-01-01' }, dayUnitValidatedById: 'client' };
    expect(validateLeaveRulesInput(forged)).toEqual(input({ sickCarryover: { regime: 'AGREEMENT', reference: 'Accord' } }));
  });
});

describe('règles de congés : changements et validation datée', () => {
  it('détecte seulement les changements réels', () => {
    const before = parseLeaveRules(stored);
    const same = input({ sickCarryover: { regime: 'AGREEMENT', reference: 'Accord' }, dayUnit: 'OUVRABLES' });
    expect(leaveRulesChanged(before, same)).toEqual({ sickCarryover: false, splitting: false, departureOrder: false, dayUnit: false, any: false });
    expect(leaveRulesChanged(before, { ...same, sickCarryover: { regime: 'AGREEMENT', reference: 'Autre' } })).toMatchObject({ sickCarryover: true, any: true });
    expect(leaveRulesChanged(before, { ...same, sickCarryover: { regime: 'LEGAL_DEFAULT', reference: 'Accord' } })).toMatchObject({ sickCarryover: true, any: true });
    expect(leaveRulesChanged(before, { ...same, dayUnit: 'OUVRES' })).toMatchObject({ sickCarryover: false, dayUnit: true, any: true });
  });

  it('re-date seulement ce qui change, au nom de l’acteur serveur', () => {
    const before = parseLeaveRules(stored);
    const next = input({ sickCarryover: { regime: 'AGREEMENT', reference: 'Accord' }, splitting: { regime: 'LEGAL_DEFAULT', reference: null }, dayUnit: 'OUVRABLES' });
    const after = applyLeaveRulesInput(before, next, leaveRulesChanged(before, next), 'b', FEBRUARY);
    expect(after.sickCarryover).toEqual({ regime: 'AGREEMENT', reference: 'Accord', validatedById: 'a', validatedAt: JANUARY });
    expect(after.splitting).toEqual({ regime: 'LEGAL_DEFAULT', reference: null, validatedById: 'b', validatedAt: FEBRUARY });
    expect(after.departureOrder).toEqual(DEFAULT_LEAVE_RULES.departureOrder);
    expect([after.dayUnit, after.dayUnitValidatedById, after.dayUnitValidatedAt]).toEqual(['OUVRABLES', 'a', JANUARY]);
  });

  it('revenir à « non défini » efface la validation précédente', () => {
    const before = parseLeaveRules(stored);
    const next = input();
    const after = applyLeaveRulesInput(before, next, leaveRulesChanged(before, next), 'b', FEBRUARY);
    expect(after).toEqual(DEFAULT_LEAVE_RULES);
  });

  it('un sujet n’est défini que si son régime est choisi', () => {
    const rules = parseLeaveRules({ leaveRules: { splitting: { regime: 'LEGAL_DEFAULT' } } });
    expect(subjectIsDefined(rules, 'splitting')).toBe(true);
    expect(subjectIsDefined(rules, 'sickCarryover')).toBe(false);
    expect(subjectIsDefined(DEFAULT_LEAVE_RULES, 'departureOrder')).toBe(false);
  });
});
