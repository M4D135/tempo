import { randomUUID } from 'node:crypto';
import { db } from '@/server/db';
import type { EmailOutbox, Prisma } from '@/generated/prisma/client';
import {
  EMAIL_BATCH_SIZE, EMAIL_LEASE_MS, EMAIL_MAX_ATTEMPTS, EMAIL_RETENTION_MS,
  EMAIL_TTL_MS, emailPreference, emailRetryDelayMs,
} from '@/server/domain/email-outbox';
import { addDays } from '@/lib/dates';
import { safeNotificationTarget } from '@/server/domain/notifications';
import { generateTeamEventOccurrences } from '@/server/domain/team-events';
import { userBelongsToTeamWhere } from './team-scope';
import { sendMail, smtpConfigured, type MailInput } from './email';
import { parseDecisionReminder } from '@/server/domain/decision-reminders';
import { getFreshEffectivePermissions } from '@/server/acl/engine';

type Tx = Prisma.TransactionClient;
export interface QueueEmailInput {
  organizationId: string;
  userId: string;
  sourceKey: string;
  eventType: string;
  actionUrl: string;
  requestId?: string;
  requestVersion?: number;
}

/** Tx obligatoire : aucune émission SMTP, même si la transaction échoue ensuite. */
export async function enqueueEmail(input: QueueEmailInput, tx: Tx, now = new Date()): Promise<void> {
  if (safeNotificationTarget(input.actionUrl) !== input.actionUrl) {
    throw new Error('email_action_url_invalid');
  }
  const recipient = await tx.user.findFirst({
    where: { id: input.userId, organizationId: input.organizationId, status: 'ACTIVE', deletedAt: null },
    select: { notifyApprovals: true, notifyDecisions: true, notifyReminders: true },
  });
  if (!recipient?.[emailPreference(input.eventType)]) return;
  const enabled = smtpConfigured();
  await tx.emailOutbox.upsert({
    where: { organizationId_userId_sourceKey: {
      organizationId: input.organizationId, userId: input.userId, sourceKey: input.sourceKey,
    } },
    update: {},
    create: {
      ...input,
      expiresAt: new Date(now.getTime() + EMAIL_TTL_MS),
      availableAt: now,
      status: enabled ? 'PENDING' : 'SKIPPED',
      completedAt: enabled ? null : now,
      lastErrorCode: enabled ? null : 'smtp_not_configured',
    },
  });
}

export interface EmailDrainResult {
  sent: number;
  retried: number;
  skipped: number;
  expired: number;
  failed: number;
}

/** Claim SQL unique : les workers concurrents ne prennent pas la même ligne. */
async function claimEmail(now: Date, organizationId?: string): Promise<EmailOutbox | null> {
  const leaseToken = randomUUID();
  const until = new Date(now.getTime() + EMAIL_LEASE_MS);
  const rows = await db.$queryRaw<EmailOutbox[]>`
    UPDATE "EmailOutbox" AS outbox
    SET "status" = 'PROCESSING', "leaseToken" = ${leaseToken}, "lockedUntil" = ${until},
        "attempts" = outbox."attempts" + 1, "updatedAt" = ${now}
    WHERE outbox."id" = (
      SELECT candidate."id" FROM "EmailOutbox" AS candidate
      WHERE ((candidate."status" = 'PENDING' AND candidate."availableAt" <= ${now})
          OR (candidate."status" = 'PROCESSING' AND candidate."lockedUntil" <= ${now}))
        AND candidate."expiresAt" > ${now}
        AND candidate."attempts" < ${EMAIL_MAX_ATTEMPTS}
        AND (${organizationId ?? null}::text IS NULL OR candidate."organizationId" = ${organizationId ?? null})
      ORDER BY candidate."availableAt", candidate."id"
      FOR UPDATE SKIP LOCKED LIMIT 1
    )
    RETURNING outbox.*
  `;
  return rows[0] ?? null;
}

async function recipientFor(row: EmailOutbox, now: Date) {
  const recipient = await db.user.findFirst({
    where: { id: row.userId, organizationId: row.organizationId, status: 'ACTIVE', deletedAt: null },
    select: { email: true, notifyApprovals: true, notifyDecisions: true, notifyReminders: true },
  });
  if (!recipient?.email || !recipient[emailPreference(row.eventType)]) return null;
  if (row.eventType === 'reminder_team_event') {
    const [, , eventId, occurrenceDate] = row.sourceKey.split(':');
    if (!eventId || !/^\d{4}-\d{2}-\d{2}$/.test(occurrenceDate ?? '')) return null;
    const event = await db.teamEvent.findFirst({
      where: { id: eventId, organizationId: row.organizationId,
        team: { organizationId: row.organizationId, active: true },
        reminderOption: { organizationId: row.organizationId, active: true } },
      select: { teamId: true, startDate: true, endDate: true, startPart: true, endPart: true,
        recurrence: true, recurrenceInterval: true, recurrenceUntil: true,
        reminderOption: { select: { daysBefore: true } }, organization: { select: { timezone: true } } },
    });
    if (!event?.reminderOption) return null;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: event.organization.timezone,
      year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    if (addDays(today, event.reminderOption.daysBefore) !== occurrenceDate) return null;
    if (!generateTeamEventOccurrences(event, { start: occurrenceDate, end: occurrenceDate })
      .some((occurrence) => occurrence.startDate === occurrenceDate)) return null;
    const member = await db.user.findFirst({
      where: { id: row.userId, organizationId: row.organizationId, status: 'ACTIVE', deletedAt: null,
        ...userBelongsToTeamWhere(event.teamId, { start: occurrenceDate, end: occurrenceDate }) },
      select: { id: true },
    });
    if (!member) return null;
  }
  if (row.requestId) {
    const reminder = parseDecisionReminder(row.eventType);
    const request = await db.leaveRequest.findFirst({
      where: { id: row.requestId, organizationId: row.organizationId },
      select: { userId: true, status: true, version: true, startDate: true, backupUserId: true,
        user: { select: { managerId: true, primaryTeam: { select: { managerId: true, organizationId: true } } } } },
    });
    if (!request || (row.requestVersion !== null && request.version !== row.requestVersion)) return null;
    if (row.eventType === 'approval_requested') {
      if (request.status !== 'PENDING') return null;
      const step = await db.approvalStep.findFirst({
        where: { leaveRequestId: row.requestId, approverUserId: row.userId, status: 'PENDING',
          leaveRequest: { organizationId: row.organizationId } },
        select: { id: true },
      });
      if (!step) return null;
    } else if (reminder) {
      if (request.status !== reminder.status || row.userId === request.userId) return null;
      const stepId = row.sourceKey.split(':')[2];
      if (!stepId) return null;
      const step = await db.approvalStep.findFirst({
        where: { leaveRequestId: row.requestId, status: 'PENDING', requestVersion: request.version,
          leaveRequest: { organizationId: row.organizationId },
        }, orderBy: { sequence: 'asc' }, select: { id: true, approverUserId: true },
      });
      if (!step || step.id !== stepId) return null;
      if (reminder.escalation) {
        if (step.approverUserId === row.userId || !(await getFreshEffectivePermissions(row.userId))?.has('request.approve.any')) return null;
      } else if (step.approverUserId !== row.userId) return null;
    } else if (row.eventType === 'reminder_leave_j1') {
      const organization = await db.organization.findUniqueOrThrow({ where: { id: row.organizationId }, select: { timezone: true } });
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: organization.timezone,
        year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
      if (request.status !== 'APPROVED' || request.startDate !== addDays(today, 1)) return null;
      const recipients = [request.backupUserId, request.user.managerId,
        request.user.primaryTeam?.organizationId === row.organizationId ? request.user.primaryTeam.managerId : null];
      if (!recipients.includes(row.userId)) return null;
    } else if (!row.eventType.startsWith('reminder_') && request.userId !== row.userId) {
      return null;
    }
  }
  return recipient;
}

/** Au moins une tentative durable. Un crash après acceptation SMTP peut produire
 * un doublon : Message-ID stable aide les clients, sans promettre exactly-once. */
export async function drainEmailOutbox(options: {
  send?: (input: MailInput) => Promise<void>;
  configured?: () => boolean;
  clock?: () => Date;
  limit?: number;
  organizationId?: string;
} = {}): Promise<EmailDrainResult> {
  const clock = options.clock ?? (() => new Date());
  const configured = options.configured ?? smtpConfigured;
  const deliver = options.send ?? sendMail;
  const now = clock();
  const scope = options.organizationId ? { organizationId: options.organizationId } : {};
  const result: EmailDrainResult = { sent: 0, retried: 0, skipped: 0, expired: 0, failed: 0 };
  // Ne jamais reprendre une ligne détenue par un autre worker avant sa lease.
  const unlocked: Prisma.EmailOutboxWhereInput = { OR: [
    { status: 'PENDING' }, { status: 'PROCESSING', lockedUntil: { lte: now } },
  ] };
  const expired = await db.emailOutbox.updateMany({
    where: { ...scope, ...unlocked, expiresAt: { lte: now } },
    data: { status: 'EXPIRED', completedAt: now, leaseToken: null, lockedUntil: null, lastErrorCode: 'expired' },
  });
  result.expired = expired.count;
  const exhausted = await db.emailOutbox.updateMany({
    where: { ...scope, ...unlocked, attempts: { gte: EMAIL_MAX_ATTEMPTS } },
    data: { status: 'FAILED', completedAt: now, leaseToken: null, lockedUntil: null, lastErrorCode: 'attempts_exhausted' },
  });
  result.failed = exhausted.count;
  await db.emailOutbox.deleteMany({
    where: { ...scope, status: { in: ['SENT', 'SKIPPED', 'EXPIRED', 'FAILED'] },
      completedAt: { lt: new Date(now.getTime() - EMAIL_RETENTION_MS) } },
  });
  if (!configured()) {
    const skipped = await db.emailOutbox.updateMany({
      where: { ...scope, ...unlocked },
      data: { status: 'SKIPPED', completedAt: now, leaseToken: null, lockedUntil: null, lastErrorCode: 'smtp_not_configured' },
    });
    result.skipped += skipped.count;
    return result;
  }
  const limit = Math.max(0, Math.min(EMAIL_BATCH_SIZE, Math.floor(options.limit ?? EMAIL_BATCH_SIZE)));
  for (let i = 0; i < limit; i++) {
    const row = await claimEmail(clock(), options.organizationId);
    if (!row) break;
    const finish = (data: Prisma.EmailOutboxUpdateManyMutationInput) => db.emailOutbox.updateMany({
      where: { id: row.id, organizationId: row.organizationId, status: 'PROCESSING', leaseToken: row.leaseToken },
      data: { ...data, lockedUntil: null, leaseToken: null },
    });
    try {
      const recipient = await recipientFor(row, clock());
      if (!recipient) {
        await finish({ status: 'SKIPPED', completedAt: clock(), lastErrorCode: 'recipient_or_event_inactive' });
        result.skipped++;
        continue;
      }
      const { composeOutboxMail } = await import('./notify-emails');
      await deliver(composeOutboxMail(row, recipient.email, clock().getTime()));
      await finish({ status: 'SENT', completedAt: clock(), lastErrorCode: null });
      result.sent++;
    } catch {
      // Ne pas conserver ni logger l'erreur SMTP : elle peut contenir une adresse
      // ou la réponse distante complète. Les diagnostics exposent un code stable.
      const failed = row.attempts >= EMAIL_MAX_ATTEMPTS;
      await finish({ status: failed ? 'FAILED' : 'PENDING', lastErrorCode: 'delivery_failed',
        completedAt: failed ? clock() : null,
        availableAt: new Date(clock().getTime() + emailRetryDelayMs(row.attempts)) });
      if (failed) result.failed++; else result.retried++;
    }
  }
  return result;
}

/** Lecture admin bornée au tenant ; aucune adresse, aucun contenu ou identifiant RH. */
export async function getEmailOutboxStatus(organizationId: string) {
  const [counts, latestErrors] = await Promise.all([
    db.emailOutbox.groupBy({ by: ['status'], where: { organizationId }, _count: { _all: true } }),
    db.emailOutbox.findMany({ where: { organizationId, lastErrorCode: { not: null } },
      orderBy: { updatedAt: 'desc' }, take: 10,
      select: { status: true, attempts: true, lastErrorCode: true, updatedAt: true } }),
  ]);
  return { smtpConfigured: smtpConfigured(), counts: counts.map((row) => ({ status: row.status, count: row._count._all })), latestErrors };
}
