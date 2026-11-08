// Saisie d'une absence pour un collaborateur (« Absence d'équipe ») et congés
// enregistrés sans pré-validation : règles pures, sans aucune I/O. Les
// permissions reçues sont l'ACL EFFECTIVE calculée par le serveur (rôles puis
// surcharges individuelles) : un refus explicite (DENY) en a déjà retiré la clé.

import { diffDays, formatDaysFr } from '@/lib/dates';

export interface RecordableLeaveType {
  code: string;
  requiresBalance: boolean;
}

/**
 * Type « constaté » (maladie, formation sans solde) : le responsable constate
 * un fait. Ni prévenance, ni durée maximale, ni blocage de couverture.
 */
export function isObservedLeaveType(type: RecordableLeaveType): boolean {
  return ['MAL', 'FORM'].includes(type.code) && !type.requiresBalance;
}

export interface RecordingRights {
  /** request.record.team : enregistrer une absence pour un membre de son périmètre. */
  canRecord: boolean;
  /** Enregistrer un congé approuvé qui débite un solde : il faut aussi le droit de pré-valider. */
  canRecordDebiting: boolean;
  /** request.approve.any : le périmètre de saisie couvre toute l'organisation. */
  wholeOrganization: boolean;
}

export function recordingRights(permissions: ReadonlySet<string> | null): RecordingRights {
  const has = (permission: string) => permissions?.has(permission) === true;
  const canRecord = has('request.record.team');
  return {
    canRecord,
    canRecordDebiting: canRecord && (has('request.approve.team') || has('request.approve.any')),
    wholeOrganization: canRecord && has('request.approve.any'),
  };
}

/** Un type sans solde reste ouvert à request.record.team seul (comportement historique). */
export function canRecordLeaveType(rights: RecordingRights, type: Pick<RecordableLeaveType, 'requiresBalance'>): boolean {
  return rights.canRecord && (!type.requiresBalance || rights.canRecordDebiting);
}

export const APPROVAL_RIGHT_REQUIRED_MESSAGE =
  'Un congé qui débite un solde (congés payés, RTT…) ne peut être enregistré directement que par une personne habilitée à pré-valider les demandes de ce collaborateur. Proposez-lui de poser sa demande depuis « Poser un congé », ou adressez-vous à son responsable.';

/** « de Marie », « d’Hugo » : complément du nom pour les textes rédigés pour autrui. */
export function ofPerson(name: string): string {
  const initial = name.trim().normalize('NFD').replace(/[̀-ͯ]/g, '').charAt(0).toLowerCase();
  return 'aeiouyh'.includes(initial) && initial !== '' ? `d’${name.trim()}` : `de ${name.trim()}`;
}

/**
 * Prévenance manquante. Pour une saisie faite par un responsable elle n'est
 * jamais bloquante (la prévenance est une obligation du salarié, pas de
 * l'employeur qui régularise) : elle devient un avertissement tracé.
 */
export function noticeShortfall(
  today: string,
  startDate: string,
  minimumNoticeDays: number | null | undefined,
): { required: number; given: number } | null {
  if (!minimumNoticeDays || minimumNoticeDays <= 0) return null;
  const given = diffDays(today, startDate);
  return given < minimumNoticeDays ? { required: minimumNoticeDays, given } : null;
}

export function recordingNoticeWarning(shortfall: { required: number; given: number }): string {
  const given = shortfall.given < 0
    ? 'la date est déjà passée'
    : shortfall.given === 0
      ? 'elle commence aujourd’hui'
      : `elle commence dans ${shortfall.given} jour${shortfall.given > 1 ? 's' : ''}`;
  return `Saisie tardive : ce type demande normalement ${shortfall.required} jours de prévenance et ${given}. L’enregistrement par un responsable reste possible et il est tracé dans le journal d’audit.`;
}

export type ExtraApprovalOutcome = 'none' | 'bypassed' | 'refused';

/**
 * Seuil de pré-validation supplémentaire d'une politique (n+2 ou
 * administration). Une saisie directe au-delà du seuil exige
 * request.approve.any : sans lui, le contrôle prévu par l'administrateur
 * ne peut pas être contourné.
 */
export function extraApprovalOutcome(input: {
  thresholdDays: number | null | undefined;
  blockDays: number;
  canApproveAny: boolean;
}): ExtraApprovalOutcome {
  if (!input.thresholdDays || input.thresholdDays <= 0 || input.blockDays <= input.thresholdDays) return 'none';
  return input.canApproveAny ? 'bypassed' : 'refused';
}

export function extraApprovalRefusal(thresholdDays: number, subjectName: string): string {
  return `Au-delà de ${formatDaysFr(thresholdDays)} consécutifs, la politique de ce type prévoit une pré-validation supplémentaire. Seule une personne habilitée à pré-valider toutes les demandes (administration) peut enregistrer directement cette absence : proposez à ${subjectName} de poser sa demande depuis « Poser un congé », ou demandez à l’administration de l’enregistrer.`;
}

/** Durée maximale consécutive dépassée, bloc d'absences accolées compris (constat L13). */
export function consecutiveLimitMessage(maximum: number, requested: number, block: number): string {
  const base = `La durée dépasse le maximum autorisé de ${formatDaysFr(maximum)} consécutifs.`;
  return block > requested
    ? `${base} Avec les absences accolées déjà posées, le bloc atteint ${formatDaysFr(block)} : réduisez cette demande ou laissez un jour travaillé entre les deux.`
    : base;
}

export interface RecordingPolicyFacts {
  observed: boolean;
  today: string;
  startDate: string;
  chargedDays: number;
  /** Bloc continu (même personne, même type) qui contient la saisie. */
  blockDays: number;
  minimumNoticeDays: number | null;
  maximumConsecutiveDays: number | null;
  extraApprovalThresholdDays: number | null;
  /** Messages des règles de couverture bloquantes (vide si rien ne bloque). */
  coverageBlockMessages: string[];
  canApproveAny: boolean;
  subjectName: string;
}

export type RecordingBlockerCode = 'too_long' | 'extra_approval_required' | 'coverage_blocked';

export interface RecordingPolicyAssessment {
  warnings: string[];
  blockers: Array<{ code: RecordingBlockerCode; message: string }>;
  noticeWaived: { required: number; given: number } | null;
  extraApproval: ExtraApprovalOutcome;
}

/**
 * Règles de politique d'une saisie pour autrui, identiques dans l'aperçu et
 * à l'enregistrement : la prévenance avertit, la durée maximale, le seuil de
 * pré-validation supplémentaire (sans request.approve.any) et une couverture
 * bloquante refusent. Un type constaté (maladie, formation) n'y est pas soumis.
 */
export function assessRecordingPolicy(facts: RecordingPolicyFacts): RecordingPolicyAssessment {
  if (facts.observed) return { warnings: [], blockers: [], noticeWaived: null, extraApproval: 'none' };
  const warnings: string[] = [];
  const blockers: RecordingPolicyAssessment['blockers'] = [];
  const noticeWaived = noticeShortfall(facts.today, facts.startDate, facts.minimumNoticeDays);
  if (noticeWaived) warnings.push(recordingNoticeWarning(noticeWaived));
  if (facts.maximumConsecutiveDays && facts.blockDays > facts.maximumConsecutiveDays) {
    blockers.push({ code: 'too_long', message: consecutiveLimitMessage(facts.maximumConsecutiveDays, facts.chargedDays, facts.blockDays) });
  }
  const extraApproval = extraApprovalOutcome({
    thresholdDays: facts.extraApprovalThresholdDays,
    blockDays: facts.blockDays,
    canApproveAny: facts.canApproveAny,
  });
  if (extraApproval === 'refused') {
    blockers.push({ code: 'extra_approval_required', message: extraApprovalRefusal(facts.extraApprovalThresholdDays!, facts.subjectName) });
  } else if (extraApproval === 'bypassed') {
    warnings.push(`Au-delà de ${formatDaysFr(facts.extraApprovalThresholdDays!)} consécutifs, cette politique prévoit une pré-validation supplémentaire : votre droit de pré-valider toutes les demandes permet de l’enregistrer directement, et c’est tracé dans le journal d’audit.`);
  }
  if (facts.coverageBlockMessages.length > 0) {
    blockers.push({ code: 'coverage_blocked', message: facts.coverageBlockMessages.join(' ') });
  }
  return { warnings, blockers, noticeWaived, extraApproval };
}

export interface RecordingInput {
  targetUserId: string;
  leaveTypeId: string;
  startDate: string;
  endDate: string;
  startPart: string;
  endPart: string;
}

/**
 * Empreinte de la saisie vérifiée. La confirmation doit porter exactement la
 * saisie prévisualisée : sinon l'écran montrerait un aperçu qui ne correspond
 * plus à ce qui serait enregistré.
 */
export function recordingInputKey(input: RecordingInput): string {
  return [input.targetUserId, input.leaveTypeId, input.startDate, input.endDate, input.startPart, input.endPart].join('|');
}

export const CANCELLATION_REASON_MAX = 2000;

export function normalizeCancellationReason(raw: string | null | undefined):
  | { ok: true; reason: string }
  | { ok: false; message: string } {
  const reason = (raw ?? '').trim();
  if (!reason) return { ok: false, message: 'Indiquez le motif de l’annulation : il est transmis à la personne concernée.' };
  if (reason.length > CANCELLATION_REASON_MAX) return { ok: false, message: 'Le motif est limité à 2 000 caractères.' };
  return { ok: true, reason };
}

/**
 * Destinataires de l'information quand un congé est enregistré, annulé ou
 * raccourci sans pré-validation par son titulaire : le N+1 actif et les
 * responsables d'équipe. Sans N+1 actif, les autres administrateurs actifs
 * (user.manage) sont informés. Jamais le titulaire lui-même.
 */
export function directLeaveAudience(input: {
  requesterId: string;
  activeManagerId: string | null;
  teamManagerIds: readonly string[];
  administratorIds: readonly string[];
}): { userIds: string[]; administratorsInformed: boolean } {
  const recipients = new Set<string>();
  const manager = input.activeManagerId && input.activeManagerId !== input.requesterId ? input.activeManagerId : null;
  if (manager) recipients.add(manager);
  for (const id of input.teamManagerIds) if (id !== input.requesterId) recipients.add(id);
  const administratorsInformed = !manager;
  if (administratorsInformed) {
    for (const id of input.administratorIds) if (id !== input.requesterId) recipients.add(id);
  }
  return { userIds: [...recipients], administratorsInformed };
}
