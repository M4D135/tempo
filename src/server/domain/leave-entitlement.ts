import { isValidISODate } from '@/lib/dates';

export type LeaveEntitlementKind = 'SICK_CARRYOVER' | 'SPLITTING';
export type LeaveEntitlementStatus = 'OPEN' | 'CREDITED' | 'NO_CREDIT' | 'CANCELLED';
export type LeaveEntitlementDecision = 'CREDIT' | 'NO_CREDIT';

export class LeaveEntitlementError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'LeaveEntitlementError';
  }
}

export interface NormalizedLeaveEntitlementDraft {
  kind: LeaveEntitlementKind;
  userId: string;
  leaveTypeId: string;
  sourcePeriodStart: string;
  quantity: number;
  basis: string;
  returnDate: string | null;
  informationDate: string | null;
  deadlineDate: string | null;
  clientRequestId: string;
}

export interface NormalizedLeaveEntitlementDecision {
  decision: LeaveEntitlementDecision;
  rightsAlreadyCarried: boolean | null;
  comment: string;
  confirm: boolean;
}

export interface CreditPreconditionsInput {
  kind: LeaveEntitlementKind;
  sourceClosed: boolean;
  rightsAlreadyCarried: boolean | null;
  expiredOnSource: number;
  alreadyCreditedForSource: number;
  quantity: number;
}

export type CreditPreconditionsResult =
  | { ok: true }
  | { ok: false; code: string; message: string };

const KINDS = ['SICK_CARRYOVER', 'SPLITTING'] as const;
const DECISIONS = ['CREDIT', 'NO_CREDIT'] as const;
const CLIENT_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isAllowed<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

function optionalCivilDate(value: unknown, code: string, label: string): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !isValidISODate(value)) {
    throw new LeaveEntitlementError(code, `${label} doit être une date civile valide ou vide.`);
  }
  return value;
}

export function validateLeaveEntitlementDraft(input: unknown): NormalizedLeaveEntitlementDraft {
  const root = record(input);
  const kind = root.kind;
  if (!isAllowed(kind, KINDS)) throw new LeaveEntitlementError('invalid_kind', 'Choisissez une nature de dossier connue.');

  const userId = text(root.userId);
  if (!userId) throw new LeaveEntitlementError('invalid_user', 'Choisissez une personne.');

  const leaveTypeId = text(root.leaveTypeId);
  if (!leaveTypeId) throw new LeaveEntitlementError('invalid_leave_type', 'Choisissez un type de congé.');

  const sourcePeriodStart = text(root.sourcePeriodStart);
  if (!isValidISODate(sourcePeriodStart)) throw new LeaveEntitlementError('invalid_source_period', 'L’exercice d’origine doit être une date civile valide.');

  const quantity = root.quantity;
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0) {
    throw new LeaveEntitlementError('invalid_quantity', 'La quantité doit être un nombre positif.');
  }
  if (quantity > 366) throw new LeaveEntitlementError('quantity_too_large', 'La quantité ne peut pas dépasser 366.');
  if (kind === 'SPLITTING' && quantity > 30) {
    throw new LeaveEntitlementError('splitting_quantity_too_large', 'La borne de saisie du fractionnement est de 30.');
  }
  if (Math.abs(quantity * 2 - Math.round(quantity * 2)) > 1e-9) {
    throw new LeaveEntitlementError('invalid_granularity', 'La quantité doit être exprimée par demi-unité (0,5).');
  }

  const basis = text(root.basis);
  if (!basis) throw new LeaveEntitlementError('basis_required', 'Indiquez comment la quantité a été établie.');
  if (basis.length > 1000) throw new LeaveEntitlementError('basis_too_long', 'La justification ne peut pas dépasser 1 000 caractères.');

  const returnDate = optionalCivilDate(root.returnDate, 'invalid_return_date', 'La date de retour');
  const informationDate = optionalCivilDate(root.informationDate, 'invalid_information_date', 'La date d’information');
  const deadlineDate = optionalCivilDate(root.deadlineDate, 'invalid_deadline_date', 'La date limite');
  if (kind === 'SPLITTING' && (returnDate !== null || informationDate !== null || deadlineDate !== null)) {
    throw new LeaveEntitlementError('splitting_dates_not_allowed', 'Les dates déclaratives sont réservées au report maladie.');
  }

  const clientRequestId = text(root.clientRequestId).toLowerCase();
  if (!CLIENT_REQUEST_ID.test(clientRequestId)) throw new LeaveEntitlementError('invalid_request_id', 'Identifiant de soumission invalide.');

  return {
    kind,
    userId,
    leaveTypeId,
    sourcePeriodStart,
    quantity,
    basis,
    returnDate,
    informationDate,
    deadlineDate,
    clientRequestId,
  };
}

export function validateLeaveEntitlementDecision(input: unknown): NormalizedLeaveEntitlementDecision {
  const root = record(input);
  const decision = root.decision;
  if (!isAllowed(decision, DECISIONS)) throw new LeaveEntitlementError('invalid_decision', 'Choisissez créditer ou sans crédit.');

  const rawRights = root.rightsAlreadyCarried;
  if (rawRights !== null && rawRights !== undefined && typeof rawRights !== 'boolean') {
    throw new LeaveEntitlementError('invalid_rights_status', 'L’état de report doit être oui, non ou inconnu.');
  }

  const comment = text(root.comment);
  if (comment.length > 1000) throw new LeaveEntitlementError('comment_too_long', 'Le commentaire ne peut pas dépasser 1 000 caractères.');

  const confirm = root.confirm;
  if (typeof confirm !== 'boolean') throw new LeaveEntitlementError('invalid_confirmation', 'La confirmation doit être booléenne.');

  return {
    decision,
    rightsAlreadyCarried: rawRights === undefined ? null : rawRights,
    comment,
    confirm,
  };
}

export function creditPreconditions(input: CreditPreconditionsInput): CreditPreconditionsResult {
  const epsilon = 1e-9;
  if (input.kind === 'SICK_CARRYOVER') {
    if (!input.sourceClosed) {
      return {
        ok: false,
        code: 'source_not_closed',
        message: 'L’exercice d’origine n’est pas clos : ses jours sont encore sur son compte. Aucun crédit n’est nécessaire.',
      };
    }
    if (input.rightsAlreadyCarried === true) {
      return {
        ok: false,
        code: 'rights_already_carried',
        message: 'Les jours ont déjà été reportés par la clôture : seule la décision sans crédit est permise.',
      };
    }
    if (input.rightsAlreadyCarried === null) {
      return {
        ok: false,
        code: 'carry_status_required',
        message: 'Déclarez si ces jours ont déjà été reportés par la clôture.',
      };
    }
    if (input.alreadyCreditedForSource + input.quantity > input.expiredOnSource + epsilon) {
      return {
        ok: false,
        code: 'exceeds_expired',
        message: 'Le cumul des crédits dépasserait la quantité expirée par la clôture sur l’exercice d’origine.',
      };
    }
    return { ok: true };
  }

  if (input.alreadyCreditedForSource > epsilon) {
    return {
      ok: false,
      code: 'splitting_already_credited',
      message: 'Un dossier de fractionnement a déjà été crédité pour cette personne, ce type et cet exercice d’origine.',
    };
  }
  return { ok: true };
}

export function creditReason(kind: LeaveEntitlementKind, caseId: string): string {
  return kind === 'SICK_CARRYOVER' ? `Report maladie décidé · ${caseId}` : `Fractionnement décidé · ${caseId}`;
}
