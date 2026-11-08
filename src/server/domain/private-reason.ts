// Motif privé d'une demande d'absence : qui peut le lire, et quand cette
// lecture doit laisser une trace (constat R3, rapport H §11).
//
// Module PUR : aucune I/O. Le service décide de la permission, ce module dit
// seulement ce qu'il faut rendre et s'il faut l'auditer.

export const PRIVATE_REASON_READ_ACTION = 'leave_request.private_reason_read';

export type PrivateReasonChannel = 'page' | 'api';

/** Type d'événement posé par l'ancien offboarding (avant le lot 4) quand il
 * réattribuait une demande future du partant à son responsable. */
export const TRANSFERRED_ON_OFFBOARD_EVENT = 'transferred_on_offboard';

/** Type d'événement posé par scripts/repair-transferred-requests.ts quand il
 * rend à son auteur une demande transférée (décision 5). Le transfert reste
 * dans l'historique ; ce retour l'annule. */
export const TRANSFER_REVERTED_EVENT = 'transfer_reverted';

/**
 * Le titulaire d'un motif est la personne qui l'a écrit. Une demande
 * réattribuée par l'ancien offboarding garde le motif du partant : son
 * nouveau titulaire n'en est pas l'auteur et le lit comme un tiers. Rendue à
 * son auteur (décision 5), elle redevient la sienne.
 */
export function isPrivateReasonAuthor(input: {
  readerId: string;
  requestUserId: string;
  eventTypes: readonly string[];
}): boolean {
  return input.readerId === input.requestUserId && !isTransferredOnOffboard(input.eventTypes);
}

/** La demande a été réattribuée par l'ancien offboarding et n'a pas été rendue
 * à son auteur depuis : ses textes sont ceux du partant (motif privé,
 * commentaire, consignes de relais). Chaque retour annule un transfert ; le
 * décompte ne dépend pas de l'ordre dans lequel les événements sont lus. */
export function isTransferredOnOffboard(eventTypes: readonly string[]): boolean {
  let pending = 0;
  for (const type of eventTypes) {
    if (type === TRANSFERRED_ON_OFFBOARD_EVENT) pending++;
    else if (type === TRANSFER_REVERTED_EVENT) pending--;
  }
  return pending > 0;
}

/**
 * Personne concernée par une lecture du motif privé, pour la trace d'audit.
 * D'ordinaire le titulaire de la demande ; pour une demande transférée, le
 * partant qui a écrit le motif (`fromUserId` de l'événement de transfert),
 * le titulaire actuel étant noté à part. `ownerId` est nul si l'événement ne
 * nomme pas le partant : la trace ne désigne jamais le titulaire à sa place.
 */
export function privateReasonSubject(request: {
  userId: string;
  events: ReadonlyArray<{ type: string; data?: unknown }>;
}): { ownerId: string } | { ownerId: string | null; holderId: string; transferred: true } {
  // Demande jamais transférée, ou rendue à son auteur : le titulaire l'a écrite.
  if (!isTransferredOnOffboard(request.events.map((event) => event.type))) return { ownerId: request.userId };
  // Premier transfert (événements dans l'ordre chronologique) : son partant
  // est l'auteur du motif, même si la demande a été transférée de nouveau.
  const transfer = request.events.find((event) => event.type === TRANSFERRED_ON_OFFBOARD_EVENT);
  if (!transfer) return { ownerId: request.userId };
  const from = transfer.data && typeof transfer.data === 'object'
    ? (transfer.data as { fromUserId?: unknown }).fromUserId
    : undefined;
  return { ownerId: typeof from === 'string' && from ? from : null, holderId: request.userId, transferred: true };
}

export interface RequestTexts {
  publicComment: string | null;
  privateReason: string | null;
  handoverNote: string | null;
}

const blank = (value: string | null | undefined) => !value?.trim();

/**
 * Textes à enregistrer quand le titulaire modifie sa demande (relecture du
 * constat R3). L'auteur garde la main sur ses textes, effacement compris.
 * Pour une demande transférée, la reprise ne montre pas les textes du partant
 * et le formulaire arrive donc vide : un champ vide les conserve tels quels.
 * Le commentaire et la consigne de relais peuvent être réécrits ; le motif
 * privé du partant ne peut être ni remplacé ni effacé par son nouveau
 * titulaire, qui le lit comme un tiers.
 */
export function requestTextsOnUpdate(input: {
  transferred: boolean;
  stored: RequestTexts;
  submitted: RequestTexts;
}): { ok: true; texts: RequestTexts } | { ok: false; reason: 'inherited_private_reason' } {
  if (!input.transferred) return { ok: true, texts: input.submitted };
  if (!blank(input.submitted.privateReason)) return { ok: false, reason: 'inherited_private_reason' };
  return {
    ok: true,
    texts: {
      privateReason: input.stored.privateReason,
      publicComment: blank(input.submitted.publicComment) ? input.stored.publicComment : input.submitted.publicComment,
      handoverNote: blank(input.submitted.handoverNote) ? input.stored.handoverNote : input.submitted.handoverNote,
    },
  };
}

export type PrivateReasonDisclosure =
  | { visible: false; audit: false }
  | { visible: true; audit: boolean };

/**
 * Le titulaire lit toujours son motif, sans trace. Une personne qui voit toute
 * l'organisation le lit aussi, et cette lecture est journalisée. Un motif vide
 * n'est jamais « rendu » : rien à lire, rien à tracer.
 */
export function privateReasonDisclosure(input: {
  isOwner: boolean;
  canViewAll: boolean;
  privateReason: string | null | undefined;
}): PrivateReasonDisclosure {
  if (!input.privateReason?.trim()) return { visible: false, audit: false };
  if (input.isOwner) return { visible: true, audit: false };
  if (input.canViewAll) return { visible: true, audit: true };
  return { visible: false, audit: false };
}

/**
 * Clé d'idempotence d'une lecture : une seule trace par lecteur, par demande
 * et par journée civile du lecteur. Elle sert de verrou applicatif ; elle ne
 * contient aucun texte libre.
 */
export function privateReasonReadKey(input: {
  organizationId: string;
  readerId: string;
  requestId: string;
  day: string;
}): string {
  return `tempo:private-reason-read:${input.organizationId}:${input.readerId}:${input.requestId}:${input.day}`;
}
