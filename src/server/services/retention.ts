/**
 * Service de purge de rétention RGPD.
 * Orchestration : transaction sérialisable, audit, idempotence naturelle (DELETE par date).
 */

import { db } from '@/server/db';
import { Prisma } from '@/generated/prisma/client';
import {
  computeCutoffs, DEFAULT_RETENTION, GLOBAL_AUDIT_DAYS, PURGEABLE_REQUEST_STATUSES, validateRetentionConfig,
} from '@/server/domain/retention';
import { todayISO } from '@/lib/dates';
import type { RetentionConfig, RetentionCutoffs } from '@/server/domain/retention';
import { JOB_RUN_RETENTION_DAYS } from '@/server/domain/job-runs';
import { audit } from './audit';
import { DomainError } from './errors';

type Tx = Prisma.TransactionClient;

export interface RetentionPurgeResult {
  purged: {
    notifications: number;
    auditEvents: number;
    requests: number;
    messages: number;
    sessions: number;
    accountRequests: number;
    attendancePunches: number;
    attendanceApprovals: number;
    attendanceCorrections: number;
    shiftSwaps: number;
    teamShifts: number;
    planningDrafts: number;
    shiftHandovers: number;
  };
  cutoffs: {
    notificationsBefore: string;
    auditBefore: string;
    archivedRequestsBefore: string;
    messagesBefore: string;
    accountRequestsBefore: string;
    /** Date civile (fuseau de l'organisation) : un jour de travail antérieur part. */
    operationsBeforeDay: string;
  };
  dryRun: boolean;
}

function toConfig(row: RetentionConfig): RetentionConfig {
  return {
    notificationsDays: row.notificationsDays,
    auditDays: row.auditDays,
    archivedRequestsDays: row.archivedRequestsDays,
    messagesDays: row.messagesDays,
    accountRequestsDays: row.accountRequestsDays,
    operationsDays: row.operationsDays,
  };
}

/** Charge (ou crée avec défauts) la policy de rétention d'une organisation. */
export async function getOrCreatePolicy(organizationId: string, tx?: Tx): Promise<RetentionConfig> {
  const client = tx ?? db;
  const existing = await client.retentionPolicy.findUnique({ where: { organizationId } });
  if (existing) return toConfig(existing);
  return toConfig(await client.retentionPolicy.create({ data: { organizationId, ...DEFAULT_RETENTION } }));
}

/** Met à jour la policy de rétention. */
export async function updatePolicy(organizationId: string, config: RetentionConfig, actorId: string): Promise<void> {
  const errors = validateRetentionConfig(config);
  if (errors.length > 0) {
    throw new DomainError('validation', errors.join(' ; '), 400);
  }
  await db.retentionPolicy.upsert({
    where: { organizationId },
    create: { organizationId, ...config },
    update: config,
  });
  await audit({
    organizationId,
    actorId,
    action: 'retention.config',
    subjectType: 'retention_policy',
    subjectId: organizationId,
    data: { ...config } as object,
  });
}

/** Lignes éligibles de chaque catégorie, partagées par la simulation et la purge. */
function purgeScopes(organizationId: string, cutoffs: RetentionCutoffs, operationsBeforeDay: string, now: Date) {
  const beforeDay = { lt: operationsBeforeDay };
  return {
    notifications: { user: { organizationId }, createdAt: { lt: cutoffs.notificationsBefore } } satisfies Prisma.NotificationWhereInput,
    auditEvents: { organizationId, createdAt: { lt: cutoffs.auditBefore } } satisfies Prisma.AuditEventWhereInput,
    // Constat R4 : brouillons, demandes retirées ou annulées et refus partent sur
    // leur dernière modification (jour du retrait ou de l'annulation).
    requests: {
      organizationId,
      status: { in: [...PURGEABLE_REQUEST_STATUSES] },
      updatedAt: { lt: cutoffs.archivedRequestsBefore },
    } satisfies Prisma.LeaveRequestWhereInput,
    messages: { organizationId, sentAt: { lt: cutoffs.messagesBefore, not: null } } satisfies Prisma.MessageWhereInput,
    // Constat T5 : une session expirée ne sert plus à rien, même jamais représentée.
    sessions: { user: { organizationId }, expiresAt: { lt: now } } satisfies Prisma.SessionWhereInput,
    // Constat T5 : une demande de compte décidée n'est gardée que la durée choisie ;
    // une demande en attente reste à traiter.
    accountRequests: {
      organizationId,
      status: { in: ['APPROVED', 'REJECTED'] },
      OR: [
        { decidedAt: { lt: cutoffs.accountRequestsBefore } },
        { decidedAt: null, createdAt: { lt: cutoffs.accountRequestsBefore } },
      ],
    } satisfies Prisma.AccountRequestWhereInput,
    // Constat R4 : données d'exploitation au-delà de operationsDays, par jour de travail.
    attendancePunches: { organizationId, workDate: beforeDay } satisfies Prisma.AttendancePunchWhereInput,
    attendanceApprovals: { organizationId, workDate: beforeDay } satisfies Prisma.AttendanceDayApprovalWhereInput,
    attendanceCorrections: { organizationId, workDate: beforeDay } satisfies Prisma.AttendanceCorrectionWhereInput,
    shiftSwaps: {
      organizationId,
      OR: [{ offeredShift: { date: beforeDay } }, { requestedShift: { date: beforeDay } }],
    } satisfies Prisma.ShiftSwapRequestWhereInput,
    teamShifts: { organizationId, date: beforeDay } satisfies Prisma.TeamShiftWhereInput,
    planningDrafts: { organizationId, endDate: beforeDay } satisfies Prisma.TeamPlanningDraftWhereInput,
    shiftHandovers: { organizationId, workDate: beforeDay } satisfies Prisma.ShiftHandoverWhereInput,
  };
}

function cutoffStrings(cutoffs: RetentionCutoffs, operationsBeforeDay: string): RetentionPurgeResult['cutoffs'] {
  return {
    notificationsBefore: cutoffs.notificationsBefore.toISOString(),
    auditBefore: cutoffs.auditBefore.toISOString(),
    archivedRequestsBefore: cutoffs.archivedRequestsBefore.toISOString(),
    messagesBefore: cutoffs.messagesBefore.toISOString(),
    accountRequestsBefore: cutoffs.accountRequestsBefore.toISOString(),
    operationsBeforeDay,
  };
}

/**
 * Exécute la purge de rétention pour une organisation.
 * Idempotent : re-exécuter supprime 0 ligne si déjà purgé.
 */
export async function runRetentionPurge(
  organizationId: string,
  opts: { dryRun?: boolean; now?: Date } = {},
): Promise<RetentionPurgeResult> {
  const { dryRun = false, now = new Date() } = opts;
  // Une simulation, y compris la première, ne doit écrire aucune ligne.
  const policy = dryRun
    ? (await db.retentionPolicy.findUnique({ where: { organizationId } })) ?? DEFAULT_RETENTION
    : await getOrCreatePolicy(organizationId);
  const cutoffs = computeCutoffs(toConfig(policy), now);
  const organization = await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { timezone: true } });
  const operationsBeforeDay = todayISO(organization.timezone, cutoffs.operationsBefore);
  const scopes = purgeScopes(organizationId, cutoffs, operationsBeforeDay, now);

  if (dryRun) {
    const [
      notifications, auditEvents, requests, messages, sessions, accountRequests,
      attendancePunches, attendanceApprovals, attendanceCorrections, shiftSwaps, teamShifts, planningDrafts, shiftHandovers,
    ] = await Promise.all([
      db.notification.count({ where: scopes.notifications }),
      db.auditEvent.count({ where: scopes.auditEvents }),
      db.leaveRequest.count({ where: scopes.requests }),
      db.message.count({ where: scopes.messages }),
      db.session.count({ where: scopes.sessions }),
      db.accountRequest.count({ where: scopes.accountRequests }),
      db.attendancePunch.count({ where: scopes.attendancePunches }),
      db.attendanceDayApproval.count({ where: scopes.attendanceApprovals }),
      db.attendanceCorrection.count({ where: scopes.attendanceCorrections }),
      db.shiftSwapRequest.count({ where: scopes.shiftSwaps }),
      db.teamShift.count({ where: scopes.teamShifts }),
      db.teamPlanningDraft.count({ where: scopes.planningDrafts }),
      db.shiftHandover.count({ where: scopes.shiftHandovers }),
    ]);
    return {
      purged: {
        notifications, auditEvents, requests, messages, sessions, accountRequests,
        attendancePunches, attendanceApprovals, attendanceCorrections, shiftSwaps, teamShifts, planningDrafts, shiftHandovers,
      },
      cutoffs: cutoffStrings(cutoffs, operationsBeforeDay),
      dryRun: true,
    };
  }

  const purged = await db.$transaction(async (tx: Tx) => {
    const counts = {
      notifications: (await tx.notification.deleteMany({ where: scopes.notifications })).count,
      auditEvents: (await tx.auditEvent.deleteMany({ where: scopes.auditEvents })).count,
      requests: (await tx.leaveRequest.deleteMany({ where: scopes.requests })).count,
      messages: (await tx.message.deleteMany({ where: scopes.messages })).count,
      sessions: (await tx.session.deleteMany({ where: scopes.sessions })).count,
      accountRequests: (await tx.accountRequest.deleteMany({ where: scopes.accountRequests })).count,
      // Les échanges référencent les services, les services leur planning.
      shiftSwaps: (await tx.shiftSwapRequest.deleteMany({ where: scopes.shiftSwaps })).count,
      teamShifts: (await tx.teamShift.deleteMany({ where: scopes.teamShifts })).count,
      planningDrafts: (await tx.teamPlanningDraft.deleteMany({ where: scopes.planningDrafts })).count,
      shiftHandovers: (await tx.shiftHandover.deleteMany({ where: scopes.shiftHandovers })).count,
      attendanceCorrections: (await tx.attendanceCorrection.deleteMany({ where: scopes.attendanceCorrections })).count,
      attendanceApprovals: (await tx.attendanceDayApproval.deleteMany({ where: scopes.attendanceApprovals })).count,
      attendancePunches: (await tx.attendancePunch.deleteMany({ where: scopes.attendancePunches })).count,
    };
    await audit(
      {
        organizationId,
        action: 'retention.purge',
        subjectType: 'retention_policy',
        subjectId: organizationId,
        data: { purged: counts, cutoffs: cutoffStrings(cutoffs, operationsBeforeDay) },
      },
      tx,
    );
    return counts;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  return { purged, cutoffs: cutoffStrings(cutoffs, operationsBeforeDay), dryRun: false };
}

/**
 * Constat T5 : purge des événements d'audit sans organisation (échecs de
 * connexion avec adresse IP), qu'aucune purge d'organisation n'atteint.
 * Lot 17 : et du suivi des tâches planifiées (JobRun, table de la
 * plateforme) au-delà de 90 jours ; le bandeau ne lit que le récent.
 */
export async function runGlobalRetentionPurge(
  opts: { dryRun?: boolean; now?: Date } = {},
): Promise<{ purged: { auditEvents: number; jobRuns: number }; auditBefore: string; jobRunsBefore: string; dryRun: boolean }> {
  const { dryRun = false, now = new Date() } = opts;
  const auditBefore = computeCutoffs({ ...DEFAULT_RETENTION, auditDays: GLOBAL_AUDIT_DAYS }, now).auditBefore;
  const where = { organizationId: null, createdAt: { lt: auditBefore } } satisfies Prisma.AuditEventWhereInput;
  const auditEvents = dryRun
    ? await db.auditEvent.count({ where })
    : (await db.auditEvent.deleteMany({ where })).count;
  const jobRunsBefore = new Date(now.getTime() - JOB_RUN_RETENTION_DAYS * 86_400_000);
  const jobRunWhere = { startedAt: { lt: jobRunsBefore } } satisfies Prisma.JobRunWhereInput;
  const jobRuns = dryRun
    ? await db.jobRun.count({ where: jobRunWhere })
    : (await db.jobRun.deleteMany({ where: jobRunWhere })).count;
  return { purged: { auditEvents, jobRuns }, auditBefore: auditBefore.toISOString(), jobRunsBefore: jobRunsBefore.toISOString(), dryRun };
}
