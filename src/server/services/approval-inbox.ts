import { db } from '@/server/db';

const ACTIVE_REQUEST_STATUSES = [
  'PENDING',
  'CANCELLATION_PENDING',
  'SHORTEN_PENDING',
] as const;

type ApprovalInboxUser = {
  id: string;
  organizationId: string;
};

export function approvalInboxWhere(
  user: ApprovalInboxUser,
  canApproveAny: boolean,
) {
  return {
    // Défaut F5 : le délégant garde la main sur les étapes qu'il a déléguées.
    ...(canApproveAny ? {} : { OR: [{ approverUserId: user.id }, { delegatedFromUserId: user.id }] }),
    status: 'PENDING' as const,
    leaveRequest: {
      organizationId: user.organizationId,
      userId: { not: user.id },
      status: { in: [...ACTIVE_REQUEST_STATUSES] },
    },
  };
}

export async function listActionableApprovalSteps(
  user: ApprovalInboxUser,
  canApproveAny: boolean,
) {
  const steps = await db.approvalStep.findMany({
    where: approvalInboxWhere(user, canApproveAny),
    include: {
      leaveRequest: {
        include: {
          user: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              displayName: true,
              avatarEmoji: true,
              avatarColor: true,
              avatarImage: true,
              avatarZoom: true,
              avatarOffsetX: true,
              avatarOffsetY: true,
            },
          },
          leaveType: {
            select: { code: true, label: true },
          },
          events: {
            where: { type: { in: ['submitted', 'cancellation_requested', 'shorten_requested'] } },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { createdAt: true },
          },
          approvalSteps: {
            where: { status: 'PENDING' },
            orderBy: { sequence: 'asc' },
          },
        },
      },
    },
    orderBy: { leaveRequest: { startDate: 'asc' } },
  });

  const seenRequests = new Set<string>();
  return steps.filter((step) => {
    const currentVersionSteps = step.leaveRequest.approvalSteps.filter(
      (candidate) => candidate.requestVersion === step.leaveRequest.version,
    );
    const currentSequence = Math.min(
      ...currentVersionSteps.map((candidate) => candidate.sequence),
    );
    const actionable =
      step.sequence === currentSequence
      && step.requestVersion === step.leaveRequest.version;
    if (!actionable || seenRequests.has(step.leaveRequest.id)) return false;
    seenRequests.add(step.leaveRequest.id);
    return true;
  });
}

export async function countActionableApprovalRequests(
  user: ApprovalInboxUser,
  canApproveAny: boolean,
): Promise<number> {
  const rows = await db.$queryRaw<[{ count: bigint }]>`
    SELECT COUNT(DISTINCT r.id)::bigint AS count
    FROM "ApprovalStep" s
    JOIN "LeaveRequest" r ON r.id = s."leaveRequestId"
    WHERE (${canApproveAny} OR s."approverUserId" = ${user.id})
      AND s.status = 'PENDING'
      AND r.status IN ('PENDING', 'CANCELLATION_PENDING', 'SHORTEN_PENDING')
      AND r."organizationId" = ${user.organizationId}
      AND r."userId" <> ${user.id}
      AND s."requestVersion" = r.version
      AND s.sequence = (
        SELECT MIN(s2.sequence) FROM "ApprovalStep" s2
        WHERE s2."leaveRequestId" = r.id
          AND s2.status = 'PENDING'
          AND s2."requestVersion" = r.version
      )
  `;
  return Number(rows[0]?.count ?? 0);
}
