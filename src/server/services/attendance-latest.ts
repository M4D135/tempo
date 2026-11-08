import { Prisma } from '@/generated/prisma/client';

export type LatestAttendanceDay = { userId: string; teamId: string; workDate: string };
type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * Dernière journée pointée de chaque personne (constats P3 et P4) : une lecture
 * indexée par personne (LATERAL … LIMIT 1 sur organizationId, userId,
 * occurredAt), jamais un tri de tout l'historique comme DISTINCT ON.
 * `teamId` : dernier pointage dans cette équipe seulement.
 */
export async function latestPunchDays(
  tx: Reader,
  input: { organizationId: string; userIds: readonly string[]; before?: Date; teamId?: string },
): Promise<LatestAttendanceDay[]> {
  const ids = [...new Set(input.userIds)];
  if (!ids.length) return [];
  return tx.$queryRaw<LatestAttendanceDay[]>(Prisma.sql`
    SELECT latest."userId", latest."teamId", latest."workDate"
    FROM unnest(ARRAY[${Prisma.join(ids)}]::text[]) AS person(id)
    CROSS JOIN LATERAL (
      SELECT "userId", "teamId", "workDate" FROM "AttendancePunch"
      WHERE "organizationId" = ${input.organizationId} AND "userId" = person.id
        ${input.before ? Prisma.sql`AND "occurredAt" <= ${input.before}` : Prisma.empty}
        ${input.teamId ? Prisma.sql`AND "teamId" = ${input.teamId}` : Prisma.empty}
      ORDER BY "occurredAt" DESC, "id" DESC
      LIMIT 1
    ) AS latest
    ORDER BY latest."userId"
  `);
}

/** Dernière journée corrigée et validée de chaque personne, même lecture indexée. */
export async function latestApprovedCorrectionDays(
  tx: Reader,
  input: { organizationId: string; userIds: readonly string[] },
): Promise<LatestAttendanceDay[]> {
  const ids = [...new Set(input.userIds)];
  if (!ids.length) return [];
  return tx.$queryRaw<LatestAttendanceDay[]>(Prisma.sql`
    SELECT latest."userId", latest."teamId", latest."workDate"
    FROM unnest(ARRAY[${Prisma.join(ids)}]::text[]) AS person(id)
    CROSS JOIN LATERAL (
      SELECT "userId", "teamId", "workDate" FROM "AttendanceCorrection"
      WHERE "organizationId" = ${input.organizationId} AND "userId" = person.id AND "status" = 'APPROVED'
      ORDER BY "workDate" DESC, "reviewedAt" DESC, "createdAt" DESC, "id" DESC
      LIMIT 1
    ) AS latest
    ORDER BY latest."userId"
  `);
}

/**
 * Personnes actives dont le dernier pointage, toutes équipes confondues, est
 * dans `teamId` (constat P3). Seules les personnes qui ont pointé dans
 * l'équipe sont examinées ; aucune ligne d'historique n'est chargée.
 */
export async function teamReminderCandidates(
  tx: Reader,
  input: { organizationId: string; teamId: string; limit: number },
): Promise<Array<{ userId: string; workDate: string }>> {
  return tx.$queryRaw<Array<{ userId: string; workDate: string }>>(Prisma.sql`
    SELECT person.id AS "userId", latest."workDate"
    FROM "User" AS person
    CROSS JOIN LATERAL (
      SELECT "teamId", "workDate" FROM "AttendancePunch"
      WHERE "organizationId" = ${input.organizationId} AND "userId" = person.id
      ORDER BY "occurredAt" DESC, "id" DESC
      LIMIT 1
    ) AS latest
    WHERE person."organizationId" = ${input.organizationId} AND person."status" = 'ACTIVE' AND person."deletedAt" IS NULL
      AND latest."teamId" = ${input.teamId}
      AND EXISTS (
        SELECT 1 FROM "AttendancePunch" AS seen
        WHERE seen."organizationId" = ${input.organizationId} AND seen."teamId" = ${input.teamId} AND seen."userId" = person.id
      )
    ORDER BY person.id
    LIMIT ${input.limit}
  `);
}
