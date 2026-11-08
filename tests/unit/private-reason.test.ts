import { describe, expect, it } from 'vitest';
import {
  isPrivateReasonAuthor, isTransferredOnOffboard, privateReasonDisclosure, privateReasonReadKey, privateReasonSubject,
  requestTextsOnUpdate,
} from '@/server/domain/private-reason';

describe('motif privé : lecture et trace (constat R3)', () => {
  it('le titulaire lit son motif sans laisser de trace', () => {
    expect(privateReasonDisclosure({ isOwner: true, canViewAll: false, privateReason: 'Rendez-vous' }))
      .toEqual({ visible: true, audit: false });
    expect(privateReasonDisclosure({ isOwner: true, canViewAll: true, privateReason: 'Rendez-vous' }))
      .toEqual({ visible: true, audit: false });
  });

  it('une personne qui voit toute l’organisation le lit, et sa lecture est tracée', () => {
    expect(privateReasonDisclosure({ isOwner: false, canViewAll: true, privateReason: 'Rendez-vous' }))
      .toEqual({ visible: true, audit: true });
  });

  it('les autres lecteurs ne reçoivent rien et ne sont pas tracés', () => {
    expect(privateReasonDisclosure({ isOwner: false, canViewAll: false, privateReason: 'Rendez-vous' }))
      .toEqual({ visible: false, audit: false });
  });

  it.each([null, undefined, '', '   '])('un motif vide (%j) n’est ni rendu ni tracé', (privateReason) => {
    expect(privateReasonDisclosure({ isOwner: false, canViewAll: true, privateReason }))
      .toEqual({ visible: false, audit: false });
  });

  it('le titulaire d’une demande transférée par l’ancien offboarding n’est pas l’auteur du motif (relecture)', () => {
    expect(isPrivateReasonAuthor({ readerId: 'moi', requestUserId: 'moi', eventTypes: ['created', 'submitted'] })).toBe(true);
    expect(isPrivateReasonAuthor({ readerId: 'autre', requestUserId: 'moi', eventTypes: [] })).toBe(false);
    expect(isPrivateReasonAuthor({ readerId: 'chef', requestUserId: 'chef', eventTypes: ['created', 'transferred_on_offboard'] })).toBe(false);
  });

  it('modifier une demande : l’auteur réécrit ou efface ses textes (relecture croisée)', () => {
    const stored = { publicComment: 'Ancien', privateReason: 'Ancien motif', handoverNote: 'Ancienne consigne' };
    const submitted = { publicComment: null, privateReason: 'Nouveau motif', handoverNote: null };
    expect(requestTextsOnUpdate({ transferred: false, stored, submitted })).toEqual({ ok: true, texts: submitted });
  });

  it('modifier une demande transférée : un champ vide conserve le texte du partant, son motif ne se remplace pas (relecture croisée)', () => {
    const stored = { publicComment: 'Commentaire du partant', privateReason: 'Motif du partant', handoverNote: 'Consigne du partant' };
    expect(isTransferredOnOffboard(['created', 'transferred_on_offboard'])).toBe(true);
    expect(isTransferredOnOffboard(['created'])).toBe(false);
    expect(requestTextsOnUpdate({ transferred: true, stored, submitted: { publicComment: null, privateReason: null, handoverNote: '  ' } }))
      .toEqual({ ok: true, texts: stored });
    expect(requestTextsOnUpdate({ transferred: true, stored, submitted: { publicComment: 'Le mien', privateReason: '', handoverNote: 'La mienne' } }))
      .toEqual({ ok: true, texts: { publicComment: 'Le mien', privateReason: 'Motif du partant', handoverNote: 'La mienne' } });
    expect(requestTextsOnUpdate({ transferred: true, stored, submitted: { publicComment: null, privateReason: 'Mon motif', handoverNote: null } }))
      .toEqual({ ok: false, reason: 'inherited_private_reason' });
    expect(requestTextsOnUpdate({ transferred: true, stored: { ...stored, privateReason: null }, submitted: { publicComment: null, privateReason: 'Mon motif', handoverNote: null } }))
      .toEqual({ ok: false, reason: 'inherited_private_reason' });
  });

  it('la trace de lecture nomme l’auteur du motif, le partant pour une demande transférée (relecture croisée)', () => {
    expect(privateReasonSubject({ userId: 'moi', events: [{ type: 'created' }] })).toEqual({ ownerId: 'moi' });
    expect(privateReasonSubject({ userId: 'chef', events: [
      { type: 'created' },
      { type: 'transferred_on_offboard', data: { fromUserId: 'partant', toUserId: 'chef' } },
      { type: 'transferred_on_offboard', data: { fromUserId: 'chef', toUserId: 'autre' } },
    ] })).toEqual({ ownerId: 'partant', holderId: 'chef', transferred: true });
    // Sans partant identifiable, la trace ne désigne pas le titulaire à sa place.
    expect(privateReasonSubject({ userId: 'chef', events: [{ type: 'transferred_on_offboard', data: null }] }))
      .toEqual({ ownerId: null, holderId: 'chef', transferred: true });
  });

  it('une demande rendue à son auteur par la réparation redevient la sienne (décision 5)', () => {
    const back = ['created', 'transferred_on_offboard', 'approved', 'transfer_reverted'];
    expect(isTransferredOnOffboard(back)).toBe(false);
    // L'ordre de lecture des événements ne change pas la conclusion.
    expect(isTransferredOnOffboard(['transfer_reverted', 'transferred_on_offboard'])).toBe(false);
    // Des transferts successifs ne sont pas annulés par un seul retour.
    expect(isTransferredOnOffboard(['transferred_on_offboard', 'transferred_on_offboard', 'transfer_reverted'])).toBe(true);
    expect(isPrivateReasonAuthor({ readerId: 'partant', requestUserId: 'partant', eventTypes: back })).toBe(true);
    expect(isPrivateReasonAuthor({ readerId: 'chef', requestUserId: 'partant', eventTypes: back })).toBe(false);
    // L'auteur retrouve la main sur ses textes.
    const stored = { publicComment: 'Commentaire', privateReason: 'Motif', handoverNote: null };
    const submitted = { publicComment: null, privateReason: 'Motif révisé', handoverNote: null };
    expect(requestTextsOnUpdate({ transferred: isTransferredOnOffboard(back), stored, submitted })).toEqual({ ok: true, texts: submitted });
    // La trace d'une lecture par un tiers nomme l'auteur, sans mention de transfert.
    expect(privateReasonSubject({ userId: 'partant', events: [
      { type: 'created' },
      { type: 'transferred_on_offboard', data: { fromUserId: 'partant', toUserId: 'chef' } },
      { type: 'transfer_reverted', data: { fromUserId: 'chef', toUserId: 'partant' } },
    ] })).toEqual({ ownerId: 'partant' });
  });

  it('la clé d’idempotence change avec le lecteur, la demande et le jour, sans texte libre', () => {
    const base = { organizationId: 'org', readerId: 'reader', requestId: 'request', day: '2031-03-04' };
    const key = privateReasonReadKey(base);
    expect(privateReasonReadKey({ ...base })).toBe(key);
    expect(privateReasonReadKey({ ...base, readerId: 'other' })).not.toBe(key);
    expect(privateReasonReadKey({ ...base, requestId: 'other' })).not.toBe(key);
    expect(privateReasonReadKey({ ...base, day: '2031-03-05' })).not.toBe(key);
    expect(privateReasonReadKey({ ...base, organizationId: 'other' })).not.toBe(key);
  });
});
