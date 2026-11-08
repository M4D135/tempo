import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { db } from '@/server/db';
import { saturdayMarkers } from '../helpers/holiday-years';

// Constat R3, relecture croisée de la vague 3 : une demande réattribuée par
// l'ancien offboardUser garde les textes du partant (motif privé, commentaire,
// consignes de relais). Son nouveau titulaire les lit comme un tiers : la
// reprise /poser?reprise= ne doit pas les lui rendre, et l'enregistrement du
// formulaire, qui arrive donc vide, ne doit ni les effacer ni les renvoyer.

const auth = vi.hoisted(() => ({ user: null as unknown }));
vi.mock('@/server/auth', () => ({
  requirePageUser: async () => auth.user,
  requireUser: async () => auth.user,
  SESSION_COOKIE: 'test',
  AuthError: class extends Error { constructor(public status: number, message: string) { super(message); } },
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
import NewLeavePage from '@/app/(app)/poser/page';
import { submitLeaveAction } from '@/app/(app)/poser/actions';
import { getRequestOr404 } from '@/server/services/leave-requests';
import { getRequestHandover, requestHandover, updateRequestHandover } from '@/server/services/handover';
import type { User } from '@/generated/prisma/client';

const run = `transfert-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const secret = `MOTIF_DU_PARTANT_${run}`;
const comment = `COMMENTAIRE_DU_PARTANT_${run}`;
const handover = `CONSIGNE_DU_PARTANT_${run}`;
const READ_ACTION = 'leave_request.private_reason_read';

function findProps(node: ReactNode, predicate: (props: Record<string, unknown>) => boolean): Record<string, unknown> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findProps(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = (node as ReactElement<Record<string, unknown>>).props;
  if (predicate(props)) return props;
  return findProps(props.children as ReactNode, predicate);
}

async function wizardInitial(requestId: string) {
  const tree = await NewLeavePage({ searchParams: Promise.resolve({ reprise: requestId }) });
  const wizard = findProps(tree, (props) => 'initial' in props && 'today' in props);
  expect(wizard).not.toBeNull();
  return { wizard: wizard!, initial: wizard!.initial as Record<string, unknown> | undefined };
}

describe.skipIf(!process.env.DATABASE_URL)('demande transférée par l’ancien offboarding : reprise et enregistrement', () => {
  let organizationId = '';
  let managerId = '';
  let leaveTypeId = '';
  let transferredId = '';
  let ownId = '';
  let revertedId = '';

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: run, slug: run } })).id;
    const departed = await db.user.create({ data: { organizationId, email: `${run}-departed@example.invalid`,
      firstName: 'Partant', lastName: 'Synthétique', status: 'DISABLED' } });
    const manager = await db.user.create({ data: { organizationId, email: `${run}-manager@example.invalid`,
      firstName: 'Responsable', lastName: 'Synthétique', role: 'MANAGER' } });
    managerId = manager.id;
    const editor = await db.aclRole.create({ data: { organizationId, name: 'Éditeur', permissions: ['request.create.self', 'request.edit.self', 'request.view.self'] } });
    await db.userAclRole.create({ data: { userId: managerId, roleId: editor.id } });
    await db.holidayCalendar.create({ data: { organizationId, name: 'Calendrier synthétique', holidays: { create: saturdayMarkers([2031]) } } });
    leaveTypeId = (await db.leaveType.create({ data: { organizationId, code: `T${Date.now() % 100000}`,
      label: 'Absence synthétique', requiresBalance: false, privacyLevel: 'SENSITIVE' } })).id;
    const base = { organizationId, userId: managerId, leaveTypeId, chargedQuantity: 1, status: 'CHANGES_REQUESTED' as const };
    transferredId = (await db.leaveRequest.create({ data: { ...base, startDate: '2031-05-06', endDate: '2031-05-06',
      privateReason: secret, publicComment: comment, handoverNote: handover } })).id;
    await db.leaveRequestEvent.create({ data: { requestId: transferredId, type: 'transferred_on_offboard', actorId: managerId,
      data: { fromUserId: departed.id, toUserId: managerId } } });
    await db.leaveRequestEvent.create({ data: { requestId: transferredId, type: 'changes_requested', actorId: managerId } });
    ownId = (await db.leaveRequest.create({ data: { ...base, startDate: '2031-05-13', endDate: '2031-05-13',
      privateReason: `MON_MOTIF_${run}`, publicComment: `MON_COMMENTAIRE_${run}`, handoverNote: `MA_CONSIGNE_${run}` } })).id;
    await db.leaveRequestEvent.create({ data: { requestId: ownId, type: 'created', actorId: managerId } });
    // Décision 5 : une demande transférée puis rendue à son auteur par
    // scripts/repair-transferred-requests.ts redevient la sienne.
    const interim = await db.user.create({ data: { organizationId, email: `${run}-interim@example.invalid`,
      firstName: 'Intérim', lastName: 'Synthétique' } });
    revertedId = (await db.leaveRequest.create({ data: { ...base, startDate: '2031-05-20', endDate: '2031-05-20',
      privateReason: `MOTIF_RENDU_${run}`, publicComment: `COMMENTAIRE_RENDU_${run}`, handoverNote: `CONSIGNE_RENDUE_${run}` } })).id;
    await db.leaveRequestEvent.createMany({ data: [
      { requestId: revertedId, type: 'created', actorId: managerId, createdAt: new Date('2031-01-02T10:00:00.000Z') },
      { requestId: revertedId, type: 'transferred_on_offboard', actorId: managerId, createdAt: new Date('2031-01-03T10:00:00.000Z'),
        data: { fromUserId: managerId, toUserId: interim.id } },
      { requestId: revertedId, type: 'transfer_reverted', actorId: null, createdAt: new Date('2031-01-04T10:00:00.000Z'),
        data: { fromUserId: interim.id, toUserId: managerId } },
    ] });
    auth.user = { ...manager, isSuperAdmin: false };
  });

  afterAll(async () => {
    if (!organizationId) return;
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.leaveRequestEvent.deleteMany({ where: { request: { organizationId } } });
    await db.approvalStep.deleteMany({ where: { leaveRequest: { organizationId } } });
    await db.leaveRequest.deleteMany({ where: { organizationId } });
    await db.leaveType.deleteMany({ where: { organizationId } });
    await db.holidayCalendar.deleteMany({ where: { organizationId } });
    await db.userAclRole.deleteMany({ where: { role: { organizationId } } });
    await db.aclRole.deleteMany({ where: { organizationId } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.organization.deleteMany({ where: { id: organizationId } });
  });

  it('la reprise ne rend au titulaire transféré ni le motif, ni le commentaire, ni la consigne du partant', async () => {
    const { wizard, initial } = await wizardInitial(transferredId);
    expect(initial?.requestId).toBe(transferredId);
    expect(initial?.privateReason).toBeUndefined();
    expect(initial?.publicComment).toBeUndefined();
    expect(initial?.handoverNote).toBeUndefined();
    expect(initial?.inheritedTexts).toBe(true);
    const serialized = JSON.stringify(wizard);
    for (const text of [secret, comment, handover]) expect(serialized).not.toContain(text);
    expect(await db.auditEvent.count({ where: { organizationId, action: READ_ACTION } })).toBe(0);
  });

  it('la reprise d’une demande dont on est l’auteur reste pré-remplie', async () => {
    const { initial } = await wizardInitial(ownId);
    expect(initial).toMatchObject({ requestId: ownId, privateReason: `MON_MOTIF_${run}`,
      publicComment: `MON_COMMENTAIRE_${run}`, handoverNote: `MA_CONSIGNE_${run}` });
    expect(initial?.inheritedTexts).toBeUndefined();
  });

  it('le détail et le panneau de passation ne révèlent pas les textes hérités au titulaire transféré', async () => {
    const reader = auth.user as User;
    expect(await getRequestOr404(reader, transferredId)).toMatchObject({ publicComment: null, handoverNote: null });
    expect(await getRequestHandover(reader, transferredId)).toMatchObject({ handoverNote: null, canManage: false, canSolicit: false });
    expect(await getRequestOr404(reader, ownId)).toMatchObject({ publicComment: `MON_COMMENTAIRE_${run}`, handoverNote: `MA_CONSIGNE_${run}` });
    expect(await getRequestHandover(reader, revertedId)).toMatchObject({ handoverNote: `CONSIGNE_RENDUE_${run}` });
    expect(await db.leaveRequest.findUniqueOrThrow({ where: { id: transferredId } })).toMatchObject({ publicComment: comment, handoverNote: handover });
    await expect(requestHandover(reader, transferredId, 1)).rejects.toMatchObject({ code: 'inherited_handover' });
    await expect(updateRequestHandover(reader, transferredId, 1, { backupUserId: null, handoverNote: 'Remplacement' }))
      .rejects.toMatchObject({ code: 'inherited_handover' });
  });

  it('enregistrer le formulaire vide ne renvoie ni n’efface les textes conservés du partant', async () => {
    const result = await submitLeaveAction({ leaveTypeId, startDate: '2031-05-07', endDate: '2031-05-07',
      startPart: 'FULL', endPart: 'FULL', asDraft: true, requestId: transferredId });
    expect(result).toMatchObject({ ok: true, requestId: transferredId, submitted: false });
    for (const text of [secret, comment, handover]) expect(JSON.stringify(result)).not.toContain(text);
    const stored = await db.leaveRequest.findUniqueOrThrow({ where: { id: transferredId } });
    expect(stored).toMatchObject({ startDate: '2031-05-07', privateReason: secret, publicComment: comment, handoverNote: handover });
  });

  it('le titulaire transféré peut écrire son commentaire et sa consigne, mais pas remplacer le motif du partant', async () => {
    const refused = await submitLeaveAction({ leaveTypeId, startDate: '2031-05-07', endDate: '2031-05-07',
      startPart: 'FULL', endPart: 'FULL', asDraft: true, requestId: transferredId, privateReason: 'Mon propre motif' });
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).not.toContain(secret);
    expect((await db.leaveRequest.findUniqueOrThrow({ where: { id: transferredId } })).privateReason).toBe(secret);

    const saved = await submitLeaveAction({ leaveTypeId, startDate: '2031-05-07', endDate: '2031-05-07',
      startPart: 'FULL', endPart: 'FULL', asDraft: true, requestId: transferredId,
      publicComment: 'Nouveau commentaire', handoverNote: 'Nouvelle consigne' });
    expect(saved.ok).toBe(true);
    expect(await db.leaveRequest.findUniqueOrThrow({ where: { id: transferredId } })).toMatchObject({
      privateReason: secret, publicComment: 'Nouveau commentaire', handoverNote: 'Nouvelle consigne' });
  });

  it('une demande rendue à son auteur lui rend ses textes à la reprise et à l’enregistrement (décision 5)', async () => {
    const { initial } = await wizardInitial(revertedId);
    expect(initial).toMatchObject({ requestId: revertedId, privateReason: `MOTIF_RENDU_${run}`,
      publicComment: `COMMENTAIRE_RENDU_${run}`, handoverNote: `CONSIGNE_RENDUE_${run}` });
    expect(initial?.inheritedTexts).toBeUndefined();
    const result = await submitLeaveAction({ leaveTypeId, startDate: '2031-05-20', endDate: '2031-05-20',
      startPart: 'FULL', endPart: 'FULL', asDraft: true, requestId: revertedId, privateReason: 'Motif révisé par son auteur' });
    expect(result.ok).toBe(true);
    expect(await db.leaveRequest.findUniqueOrThrow({ where: { id: revertedId } })).toMatchObject({
      privateReason: 'Motif révisé par son auteur', publicComment: null, handoverNote: null });
  });

  it('l’auteur d’une demande garde la main sur ses textes, effacement compris', async () => {
    const result = await submitLeaveAction({ leaveTypeId, startDate: '2031-05-13', endDate: '2031-05-13',
      startPart: 'FULL', endPart: 'FULL', asDraft: true, requestId: ownId, privateReason: 'Motif révisé' });
    expect(result.ok).toBe(true);
    expect(await db.leaveRequest.findUniqueOrThrow({ where: { id: ownId } })).toMatchObject({
      privateReason: 'Motif révisé', publicComment: null, handoverNote: null });
  });
});
