// scripts/preflight-t4-integrity.ts
/**
 * Préflight T4 — lecture seule.
 *
 * Compte les violations d'intégrité cœur/grand livre sans exposer de données
 * ni d'identifiants. À lancer avant la migration.
 *
 * Sortie :
 *   - exit 0 si aucune violation ;
 *   - exit 1 si violations.
 *
 * Usage :
 *   TEMPO_ENV=prod DATABASE_URL=... npx tsx scripts/preflight-t4-integrity.ts
 */
import 'dotenv/config';
import { db } from '../src/server/db';

const validDate = (col: string) => `
  CASE
    WHEN ${col} !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN false
    WHEN substring(${col} from 1 for 4)::int < 1 OR substring(${col} from 1 for 4)::int > 9999 THEN false
    WHEN substring(${col} from 6 for 2)::int < 1 OR substring(${col} from 6 for 2)::int > 12 THEN false
    WHEN substring(${col} from 9 for 2)::int < 1 OR substring(${col} from 9 for 2)::int > 31 THEN false
    ELSE substring(${col} from 9 for 2)::int <= extract(day from make_date(
      substring(${col} from 1 for 4)::int,
      substring(${col} from 6 for 2)::int,
      1
    ) + interval '1 month - 1 day')
  END
`;

const halfStep = (col: string) => `${col} IS NOT NULL AND ${col}::text NOT IN ('NaN', 'Infinity', '-Infinity') AND (${col} * 2) = floor(${col} * 2)`;

const ledgerSign = (typeCol: string, qtyCol: string) => `
  CASE ${typeCol}::text
    WHEN 'ALLOCATION' THEN ${qtyCol} > 0
    WHEN 'ACCRUAL' THEN ${qtyCol} > 0
    WHEN 'CARRYOVER' THEN ${qtyCol} > 0
    WHEN 'MIGRATION' THEN ${qtyCol} > 0
    WHEN 'RESTITUTION' THEN ${qtyCol} > 0
    WHEN 'RESERVATION_RELEASE' THEN ${qtyCol} > 0
    WHEN 'RESERVATION' THEN ${qtyCol} < 0
    WHEN 'CONSUMPTION' THEN ${qtyCol} < 0
    WHEN 'EXPIRATION' THEN ${qtyCol} < 0
    WHEN 'CARRYOVER_OUT' THEN ${qtyCol} < 0
    WHEN 'ADJUSTMENT' THEN ${qtyCol} <> 0
    ELSE false
  END
`;

async function main() {
  const violations = await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '2s'");
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '10s'");
    async function count(sql: string): Promise<number> {
      const rows = await tx.$queryRawUnsafe<Array<{ count: number }>>(sql);
      return Number(rows[0]?.count ?? 0);
    }
    const violations = {
    leaveRequestOrganizationOrphan: await count(`
      SELECT count(*)::int AS count
      FROM "LeaveRequest" lr
      WHERE NOT EXISTS (
        SELECT 1 FROM "Organization" o WHERE o.id = lr."organizationId"
      )
    `),

    leaveRequestUserCrossTenant: await count(`
      SELECT count(*)::int AS count
      FROM "LeaveRequest" lr
      WHERE NOT EXISTS (
        SELECT 1 FROM "User" u
        WHERE u.id = lr."userId"
          AND u."organizationId" = lr."organizationId"
      )
    `),

    leaveRequestTypeCrossTenant: await count(`
      SELECT count(*)::int AS count
      FROM "LeaveRequest" lr
      WHERE NOT EXISTS (
        SELECT 1 FROM "LeaveType" lt
        WHERE lt.id = lr."leaveTypeId"
          AND lt."organizationId" = lr."organizationId"
      )
    `),

    leaveRequestPolicyCrossTenant: await count(`
      SELECT count(*)::int AS count
      FROM "LeaveRequest" lr
      WHERE lr."policyId" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
          FROM "LeavePolicy" p
          JOIN "LeaveType" lt ON lt.id = p."leaveTypeId"
          WHERE p.id = lr."policyId"
            AND lt."organizationId" = lr."organizationId"
        )
    `),

    leaveRequestBackupCrossTenant: await count(`
      SELECT count(*)::int AS count
      FROM "LeaveRequest" lr
      WHERE lr."backupUserId" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM "User" u
          WHERE u.id = lr."backupUserId"
            AND u."organizationId" = lr."organizationId"
        )
    `),

    leaveRequestInvalidDates: await count(`
      SELECT count(*)::int AS count
      FROM "LeaveRequest" lr
      WHERE NOT (
        ${validDate('lr."startDate"')}
        AND ${validDate('lr."endDate"')}
        AND lr."startDate" <= lr."endDate"
      )
    `),

    leaveRequestInvalidQuantity: await count(`
      SELECT count(*)::int AS count
      FROM "LeaveRequest" lr
      WHERE lr."chargedQuantity" < 0
         OR NOT (${halfStep('lr."chargedQuantity"')})
    `),

    balanceAccountCrossTenant: await count(`
      SELECT count(*)::int AS count
      FROM "LeaveBalanceAccount" a
      LEFT JOIN "User" u ON u.id = a."userId"
      LEFT JOIN "LeaveType" lt ON lt.id = a."leaveTypeId"
      WHERE u."organizationId" IS NULL
         OR lt."organizationId" IS NULL
         OR u."organizationId" <> lt."organizationId"
    `),

    balanceAccountInvalidDates: await count(`
      SELECT count(*)::int AS count FROM "LeaveBalanceAccount" a
      WHERE NOT (${validDate('a."periodStart"')} AND ${validDate('a."periodEnd"')} AND a."periodStart" <= a."periodEnd")
    `),
    ledgerInvalidDate: await count(`
      SELECT count(*)::int AS count FROM "LeaveBalanceTransaction" t WHERE NOT (${validDate('t."effectiveDate"')})
    `),
    ledgerInvalidQuantity: await count(`
      SELECT count(*)::int AS count
      FROM "LeaveBalanceTransaction" t
      WHERE t."quantity" = 0
         OR NOT (${halfStep('t."quantity"')})
         OR NOT (${ledgerSign('t."type"', 't."quantity"')})
    `),

    ledgerRequestCrossTenant: await count(`
      SELECT count(*)::int AS count
      FROM "LeaveBalanceTransaction" t
      WHERE t."requestId" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
          FROM "LeaveRequest" lr
          WHERE lr.id = t."requestId"
            AND lr."organizationId" = (
              SELECT u."organizationId"
              FROM "LeaveBalanceAccount" a
              JOIN "User" u ON u.id = a."userId"
              WHERE a.id = t."accountId"
            )
        )
    `),

    ledgerAdjustmentCrossTenant: await count(`
      SELECT count(*)::int AS count
      FROM "LeaveBalanceTransaction" t
      WHERE t."adjustmentRequestId" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
          FROM "BalanceAdjustmentRequest" bar
          WHERE bar.id = t."adjustmentRequestId"
            AND bar."organizationId" = (
              SELECT u."organizationId"
              FROM "LeaveBalanceAccount" a
              JOIN "User" u ON u.id = a."userId"
              WHERE a.id = t."accountId"
            )
        )
    `),

    ledgerCreatorCrossTenant: await count(`
      SELECT count(*)::int AS count
      FROM "LeaveBalanceTransaction" t
      WHERE t."createdById" IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM "User" cu
          WHERE cu.id = t."createdById"
            AND cu."organizationId" <> (
              SELECT u."organizationId"
              FROM "LeaveBalanceAccount" a
              JOIN "User" u ON u.id = a."userId"
              WHERE a.id = t."accountId"
            )
        )
    `),

    balanceAdjustmentRequestCrossTenant: await count(`
      SELECT count(*)::int AS count
      FROM "BalanceAdjustmentRequest" bar
      WHERE NOT EXISTS (
        SELECT 1 FROM "User" u
        WHERE u.id = bar."requesterId"
          AND u."organizationId" = bar."organizationId"
      )
      OR NOT EXISTS (
        SELECT 1 FROM "LeaveType" lt
        WHERE lt.id = bar."leaveTypeId"
          AND lt."organizationId" = bar."organizationId"
      )
      OR NOT EXISTS (
        SELECT 1 FROM "User" u
        WHERE u.id = bar."approverUserId"
          AND u."organizationId" = bar."organizationId"
      )
      OR (
        bar."decidedById" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM "User" u
          WHERE u.id = bar."decidedById"
            AND u."organizationId" = bar."organizationId"
        )
      )
      OR (
        bar."delegatedFromUserId" IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM "User" u
          WHERE u.id = bar."delegatedFromUserId"
            AND u."organizationId" <> bar."organizationId"
        )
      )
    `),
  };

    return violations;
  }, { timeout: 60_000, isolationLevel: 'RepeatableRead' });
  const ok = Object.values(violations).every((value) => value === 0);

  console.log(JSON.stringify({ ok, violations }, null, 2));
  process.exitCode = ok ? 0 : 1;
}

main()
  .catch((error) => {
    console.error('Précontrôle T4 interrompu :', error instanceof Error ? error.name : 'Erreur inconnue');
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
