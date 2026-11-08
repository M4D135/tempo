import { handleApi } from '@/server/api';
import { getEffectivePermissions, requireAnyPermission } from '@/server/acl/engine';
import { listActionableApprovalSteps } from '@/server/services/approval-inbox';

export const GET = handleApi(async () => {
  const user = await requireAnyPermission([
    'request.approve.team',
    'request.approve.any',
  ]);
  const permissions = await getEffectivePermissions(user.id);
  const actionable = await listActionableApprovalSteps(
    user,
    permissions.has('request.approve.any'),
  );

  return Response.json({
    items: actionable.map((s) => ({
      requestId: s.leaveRequest.id,
      version: s.leaveRequest.version,
      status: s.leaveRequest.status,
      requester: {
        id: s.leaveRequest.user.id,
        firstName: s.leaveRequest.user.firstName,
        lastName: s.leaveRequest.user.lastName,
        displayName: s.leaveRequest.user.displayName,
        emoji: s.leaveRequest.user.avatarEmoji,
        color: s.leaveRequest.user.avatarColor,
      },
      leaveType: {
        code: s.leaveRequest.leaveType.code,
        label: s.leaveRequest.leaveType.label,
      },
      startDate: s.leaveRequest.startDate,
      endDate: s.leaveRequest.endDate,
      chargedQuantity: Number(s.leaveRequest.chargedQuantity),
      delegated: !!s.delegatedFromUserId,
    })),
  });
});
