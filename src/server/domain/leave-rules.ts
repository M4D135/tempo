// Règles de congés applicables : domaine pur, sans Prisma ni I/O.
export type LeaveRuleSubjectKey = 'sickCarryover' | 'splitting' | 'departureOrder';
export type LeaveRuleRegime = 'NOT_DEFINED' | 'LEGAL_DEFAULT' | 'AGREEMENT';
export type LeaveRuleDayUnit = 'UNKNOWN' | 'OUVRABLES' | 'OUVRES';

export type LeaveRuleSubject = {
  regime: LeaveRuleRegime;
  reference: string | null;
  validatedById: string | null;
  validatedAt: string | null;
};

export type LeaveRules = {
  sickCarryover: LeaveRuleSubject;
  splitting: LeaveRuleSubject;
  departureOrder: LeaveRuleSubject;
  dayUnit: LeaveRuleDayUnit;
  dayUnitValidatedById: string | null;
  dayUnitValidatedAt: string | null;
};

export interface LeaveRuleSubjectInput {
  regime: LeaveRuleRegime;
  reference: string | null;
}

export interface LeaveRulesInput {
  sickCarryover: LeaveRuleSubjectInput;
  splitting: LeaveRuleSubjectInput;
  departureOrder: LeaveRuleSubjectInput;
  dayUnit: LeaveRuleDayUnit;
}

export interface LeaveRulesChange {
  sickCarryover: boolean;
  splitting: boolean;
  departureOrder: boolean;
  dayUnit: boolean;
  any: boolean;
}

export class LeaveRulesError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'LeaveRulesError';
  }
}

export const LEAVE_RULE_SUBJECT_KEYS = ['sickCarryover', 'splitting', 'departureOrder'] as const;
export const LEAVE_RULE_REGIMES = ['NOT_DEFINED', 'LEGAL_DEFAULT', 'AGREEMENT'] as const;
export const LEAVE_RULE_DAY_UNITS = ['UNKNOWN', 'OUVRABLES', 'OUVRES'] as const;

export const DEFAULT_LEAVE_RULE_SUBJECT: LeaveRuleSubject = {
  regime: 'NOT_DEFINED',
  reference: null,
  validatedById: null,
  validatedAt: null,
};

export const DEFAULT_LEAVE_RULES: LeaveRules = {
  sickCarryover: { ...DEFAULT_LEAVE_RULE_SUBJECT },
  splitting: { ...DEFAULT_LEAVE_RULE_SUBJECT },
  departureOrder: { ...DEFAULT_LEAVE_RULE_SUBJECT },
  dayUnit: 'UNKNOWN',
  dayUnitValidatedById: null,
  dayUnitValidatedAt: null,
};

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function isAllowed<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

function normalizeReference(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 300) return undefined;
  return trimmed;
}

function parseValidatorId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseValidatorAt(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseSubject(raw: unknown): LeaveRuleSubject {
  const subject = record(raw);
  const regime = subject.regime;
  if (!isAllowed(regime, LEAVE_RULE_REGIMES) || regime === 'NOT_DEFINED') return { ...DEFAULT_LEAVE_RULE_SUBJECT };
  const reference = normalizeReference(subject.reference);
  if (reference === undefined || (regime === 'AGREEMENT' && reference === null)) return { ...DEFAULT_LEAVE_RULE_SUBJECT };
  return {
    regime,
    reference,
    validatedById: parseValidatorId(subject.validatedById),
    validatedAt: parseValidatorAt(subject.validatedAt),
  };
}

export function parseLeaveRules(settings: unknown): LeaveRules {
  const root = record(settings);
  const raw = record(root.leaveRules);
  const dayUnit = isAllowed(raw.dayUnit, LEAVE_RULE_DAY_UNITS) ? raw.dayUnit : 'UNKNOWN';
  return {
    sickCarryover: parseSubject(raw.sickCarryover),
    splitting: parseSubject(raw.splitting),
    departureOrder: parseSubject(raw.departureOrder),
    dayUnit,
    dayUnitValidatedById: dayUnit === 'UNKNOWN' ? null : parseValidatorId(raw.dayUnitValidatedById),
    dayUnitValidatedAt: dayUnit === 'UNKNOWN' ? null : parseValidatorAt(raw.dayUnitValidatedAt),
  };
}

function validateReference(value: unknown, regime: LeaveRuleRegime): string | null {
  if (value === null || value === undefined) {
    if (regime === 'AGREEMENT') throw new LeaveRulesError('reference_required', 'Une référence est obligatoire pour un accord ou une convention.');
    return null;
  }
  if (typeof value !== 'string') {
    if (regime === 'AGREEMENT') throw new LeaveRulesError('reference_required', 'Une référence est obligatoire pour un accord ou une convention.');
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length > 300) throw new LeaveRulesError('reference_too_long', 'La référence doit faire au plus 300 caractères.');
  if (trimmed.length === 0) {
    if (regime === 'AGREEMENT') throw new LeaveRulesError('reference_required', 'Une référence est obligatoire pour un accord ou une convention.');
    return null;
  }
  return trimmed;
}

function validateSubject(raw: unknown): LeaveRuleSubjectInput {
  const subject = record(raw);
  const regime = subject.regime;
  if (!isAllowed(regime, LEAVE_RULE_REGIMES)) throw new LeaveRulesError('invalid_regime', 'Le régime choisi est inconnu.');
  if (regime === 'NOT_DEFINED') return { regime, reference: null };
  return { regime, reference: validateReference(subject.reference, regime) };
}

export function validateLeaveRulesInput(input: unknown): LeaveRulesInput {
  const root = record(input);
  const dayUnit = root.dayUnit;
  if (!isAllowed(dayUnit, LEAVE_RULE_DAY_UNITS)) throw new LeaveRulesError('invalid_day_unit', 'L’unité de décompte est inconnue.');
  return {
    sickCarryover: validateSubject(root.sickCarryover),
    splitting: validateSubject(root.splitting),
    departureOrder: validateSubject(root.departureOrder),
    dayUnit,
  };
}

function subjectChanged(before: LeaveRuleSubject, input: LeaveRuleSubjectInput): boolean {
  const reference = input.regime === 'NOT_DEFINED' ? null : input.reference;
  return before.regime !== input.regime || before.reference !== reference;
}

export function leaveRulesChanged(before: LeaveRules, input: LeaveRulesInput): LeaveRulesChange {
  const sickCarryover = subjectChanged(before.sickCarryover, input.sickCarryover);
  const splitting = subjectChanged(before.splitting, input.splitting);
  const departureOrder = subjectChanged(before.departureOrder, input.departureOrder);
  const dayUnit = before.dayUnit !== input.dayUnit;
  return { sickCarryover, splitting, departureOrder, dayUnit, any: sickCarryover || splitting || departureOrder || dayUnit };
}

function applySubject(before: LeaveRuleSubject, input: LeaveRuleSubjectInput, changed: boolean, actorId: string, now: string): LeaveRuleSubject {
  if (!changed) return before;
  if (input.regime === 'NOT_DEFINED') return { ...DEFAULT_LEAVE_RULE_SUBJECT };
  return { regime: input.regime, reference: input.reference, validatedById: actorId, validatedAt: now };
}

export function applyLeaveRulesInput(before: LeaveRules, input: LeaveRulesInput, change: LeaveRulesChange, actorId: string, now: string): LeaveRules {
  return {
    sickCarryover: applySubject(before.sickCarryover, input.sickCarryover, change.sickCarryover, actorId, now),
    splitting: applySubject(before.splitting, input.splitting, change.splitting, actorId, now),
    departureOrder: applySubject(before.departureOrder, input.departureOrder, change.departureOrder, actorId, now),
    dayUnit: input.dayUnit,
    dayUnitValidatedById: change.dayUnit ? (input.dayUnit === 'UNKNOWN' ? null : actorId) : before.dayUnitValidatedById,
    dayUnitValidatedAt: change.dayUnit ? (input.dayUnit === 'UNKNOWN' ? null : now) : before.dayUnitValidatedAt,
  };
}

export function subjectIsDefined(rules: LeaveRules, subject: LeaveRuleSubjectKey): boolean {
  return rules[subject].regime !== 'NOT_DEFINED';
}
