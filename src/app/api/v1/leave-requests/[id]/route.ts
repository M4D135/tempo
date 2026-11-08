import { handleApi } from '@/server/api';
import { requireUser } from '@/server/auth';
import { getRequestOr404 } from '@/server/services/leave-requests';
import { revealPrivateReason } from '@/server/services/private-reason-access';

export const GET = handleApi(async (_req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  const r = await getRequestOr404(user, id);
  // Le motif privé n'est rendu qu'au demandeur et à qui voit toute
  // l'organisation ; toute lecture par un tiers est tracée (constat R3).
  const privateReason = await revealPrivateReason(user, r, 'api');
  return Response.json({
    id: r.id,
    user: { id: r.user.id, firstName: r.user.firstName, lastName: r.user.lastName },
    leaveType: { id: r.leaveType.id, code: r.leaveType.code, label: r.leaveType.label },
    startDate: r.startDate,
    endDate: r.endDate,
    startPart: r.startPart,
    endPart: r.endPart,
    chargedQuantity: Number(r.chargedQuantity),
    status: r.status,
    version: r.version,
    publicComment: r.publicComment,
    privateReason,
    backupUser: r.backupUser ? { id: r.backupUser.id, firstName: r.backupUser.firstName } : null,
    approvalSteps: r.approvalSteps.map((s) => ({
      sequence: s.sequence,
      status: s.status,
      approver: { id: s.approver.id, firstName: s.approver.firstName, lastName: s.approver.lastName },
      delegated: !!s.delegatedFromUserId,
      comment: s.comment,
      actedAt: s.actedAt,
    })),
    events: r.events.map((e) => ({ type: e.type, createdAt: e.createdAt })),
  });
});
