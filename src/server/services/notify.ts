import { db } from '@/server/db';
import type { Prisma } from '@/generated/prisma/client';
import { enqueueEmail } from './email-outbox';

type Tx = Prisma.TransactionClient;

export interface NotifyInput {
  userId: string;
  /** Fourni par les jobs : un destinataire ne peut pas changer le tenant. */
  organizationId?: string;
  type: string;
  title: string;
  body?: string;
  actionUrl?: string;
  sourceKey?: string;
  emailRequestId?: string;
}

const DECISION_TYPES = new Set([
  'request_approved', 'request_rejected', 'changes_requested',
  'cancellation_approved', 'cancellation_rejected',
  'balance_adjustment_approved', 'balance_adjustment_rejected',
]);
const APPROVAL_TYPES = new Set([
  'approval_requested', 'cancellation_requested', 'request_cancelled',
  'balance_adjustment_requested', 'balance_adjustment_reassigned',
]);
export type NotifyResult = 'created' | 'existing' | 'skipped';

/** Notification + éventuel rappel email atomiques, avec préférences revalidées. */
export async function notify(input: NotifyInput, tx?: Tx): Promise<NotifyResult> {
  if (!tx) return db.$transaction((client) => notify(input, client));
  const reminder = input.type.startsWith('reminder_');
  const recipient = await tx.user.findFirst({
    where: { id: input.userId, ...(input.organizationId ? { organizationId: input.organizationId } : {}),
      ...(reminder ? { status: 'ACTIVE', deletedAt: null } : {}) },
    select: { organizationId: true, notifyDecisions: true, notifyApprovals: true, notifyReminders: true },
  });
  if (!recipient
    || (DECISION_TYPES.has(input.type) && !recipient.notifyDecisions)
    || (APPROVAL_TYPES.has(input.type) && !recipient.notifyApprovals)
    || (reminder && !recipient.notifyReminders)) return 'skipped';
  const data = {
    userId: input.userId, type: input.type, title: input.title,
    body: input.body ?? null, actionUrl: input.actionUrl ?? null, sourceKey: input.sourceKey ?? null,
  };
  if (input.sourceKey) {
    const inserted = await tx.notification.createMany({ data: [data], skipDuplicates: true });
    if (!inserted.count) return 'existing';
  } else {
    await tx.notification.create({ data });
  }
  if (reminder && input.sourceKey) {
    await enqueueEmail({
      organizationId: recipient.organizationId, userId: input.userId,
      sourceKey: input.sourceKey, eventType: input.type, actionUrl: input.actionUrl ?? '/notifications',
      requestId: input.emailRequestId,
    }, tx);
  }
  return 'created';
}
