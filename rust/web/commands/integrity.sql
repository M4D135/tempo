-- leaveRequestOrganizationOrphan
    SELECT count(*)::int AS count
    FROM "LeaveRequest" lr
    WHERE NOT EXISTS (
      SELECT 1 FROM "Organization" o WHERE o.id = lr."organizationId"
    )

-- leaveRequestUserCrossTenant
    SELECT count(*)::int AS count
    FROM "LeaveRequest" lr
    WHERE NOT EXISTS (
      SELECT 1 FROM "User" u
      WHERE u.id = lr."userId"
        AND u."organizationId" = lr."organizationId"
    )

-- leaveRequestTypeCrossTenant
    SELECT count(*)::int AS count
    FROM "LeaveRequest" lr
    WHERE NOT EXISTS (
      SELECT 1 FROM "LeaveType" lt
      WHERE lt.id = lr."leaveTypeId"
        AND lt."organizationId" = lr."organizationId"
    )

-- leaveRequestPolicyCrossTenant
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

-- leaveRequestBackupCrossTenant
    SELECT count(*)::int AS count
    FROM "LeaveRequest" lr
    WHERE lr."backupUserId" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM "User" u
        WHERE u.id = lr."backupUserId"
          AND u."organizationId" = lr."organizationId"
      )

-- leaveRequestInvalidDates
    SELECT count(*)::int AS count
    FROM "LeaveRequest" lr
    WHERE NOT (
      CASE
        WHEN lr."startDate" !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN false
        WHEN substring(lr."startDate" from 1 for 4)::int < 1 OR substring(lr."startDate" from 1 for 4)::int > 9999 THEN false
        WHEN substring(lr."startDate" from 6 for 2)::int < 1 OR substring(lr."startDate" from 6 for 2)::int > 12 THEN false
        WHEN substring(lr."startDate" from 9 for 2)::int < 1 OR substring(lr."startDate" from 9 for 2)::int > 31 THEN false
        ELSE substring(lr."startDate" from 9 for 2)::int <= extract(day from make_date(
          substring(lr."startDate" from 1 for 4)::int,
          substring(lr."startDate" from 6 for 2)::int,
          1
        ) + interval '1 month - 1 day')
      END
      AND CASE
        WHEN lr."endDate" !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN false
        WHEN substring(lr."endDate" from 1 for 4)::int < 1 OR substring(lr."endDate" from 1 for 4)::int > 9999 THEN false
        WHEN substring(lr."endDate" from 6 for 2)::int < 1 OR substring(lr."endDate" from 6 for 2)::int > 12 THEN false
        WHEN substring(lr."endDate" from 9 for 2)::int < 1 OR substring(lr."endDate" from 9 for 2)::int > 31 THEN false
        ELSE substring(lr."endDate" from 9 for 2)::int <= extract(day from make_date(
          substring(lr."endDate" from 1 for 4)::int,
          substring(lr."endDate" from 6 for 2)::int,
          1
        ) + interval '1 month - 1 day')
      END
      AND lr."startDate" <= lr."endDate"
    )

-- leaveRequestInvalidQuantity
    SELECT count(*)::int AS count
    FROM "LeaveRequest" lr
    WHERE lr."chargedQuantity" < 0
       OR NOT (lr."chargedQuantity" IS NOT NULL AND lr."chargedQuantity"::text NOT IN ('NaN', 'Infinity', '-Infinity') AND (lr."chargedQuantity" * 2) = floor(lr."chargedQuantity" * 2))

-- balanceAccountCrossTenant
    SELECT count(*)::int AS count
    FROM "LeaveBalanceAccount" a
    LEFT JOIN "User" u ON u.id = a."userId"
    LEFT JOIN "LeaveType" lt ON lt.id = a."leaveTypeId"
    WHERE u."organizationId" IS NULL
       OR lt."organizationId" IS NULL
       OR u."organizationId" <> lt."organizationId"

-- balanceAccountInvalidDates
    SELECT count(*)::int AS count FROM "LeaveBalanceAccount" a
    WHERE NOT (CASE
        WHEN a."periodStart" !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN false
        WHEN substring(a."periodStart" from 1 for 4)::int < 1 OR substring(a."periodStart" from 1 for 4)::int > 9999 THEN false
        WHEN substring(a."periodStart" from 6 for 2)::int < 1 OR substring(a."periodStart" from 6 for 2)::int > 12 THEN false
        WHEN substring(a."periodStart" from 9 for 2)::int < 1 OR substring(a."periodStart" from 9 for 2)::int > 31 THEN false
        ELSE substring(a."periodStart" from 9 for 2)::int <= extract(day from make_date(
          substring(a."periodStart" from 1 for 4)::int,
          substring(a."periodStart" from 6 for 2)::int,
          1
        ) + interval '1 month - 1 day')
      END AND CASE
        WHEN a."periodEnd" !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN false
        WHEN substring(a."periodEnd" from 1 for 4)::int < 1 OR substring(a."periodEnd" from 1 for 4)::int > 9999 THEN false
        WHEN substring(a."periodEnd" from 6 for 2)::int < 1 OR substring(a."periodEnd" from 6 for 2)::int > 12 THEN false
        WHEN substring(a."periodEnd" from 9 for 2)::int < 1 OR substring(a."periodEnd" from 9 for 2)::int > 31 THEN false
        ELSE substring(a."periodEnd" from 9 for 2)::int <= extract(day from make_date(
          substring(a."periodEnd" from 1 for 4)::int,
          substring(a."periodEnd" from 6 for 2)::int,
          1
        ) + interval '1 month - 1 day')
      END AND a."periodStart" <= a."periodEnd")

-- ledgerInvalidDate
    SELECT count(*)::int AS count FROM "LeaveBalanceTransaction" t WHERE NOT (CASE
        WHEN t."effectiveDate" !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN false
        WHEN substring(t."effectiveDate" from 1 for 4)::int < 1 OR substring(t."effectiveDate" from 1 for 4)::int > 9999 THEN false
        WHEN substring(t."effectiveDate" from 6 for 2)::int < 1 OR substring(t."effectiveDate" from 6 for 2)::int > 12 THEN false
        WHEN substring(t."effectiveDate" from 9 for 2)::int < 1 OR substring(t."effectiveDate" from 9 for 2)::int > 31 THEN false
        ELSE substring(t."effectiveDate" from 9 for 2)::int <= extract(day from make_date(
          substring(t."effectiveDate" from 1 for 4)::int,
          substring(t."effectiveDate" from 6 for 2)::int,
          1
        ) + interval '1 month - 1 day')
      END)

-- ledgerInvalidQuantity
    SELECT count(*)::int AS count
    FROM "LeaveBalanceTransaction" t
    WHERE t."quantity" = 0
       OR NOT (t."quantity" IS NOT NULL AND t."quantity"::text NOT IN ('NaN', 'Infinity', '-Infinity') AND (t."quantity" * 2) = floor(t."quantity" * 2))
       OR NOT (CASE t."type"::text
        WHEN 'ALLOCATION' THEN t."quantity" > 0
        WHEN 'ACCRUAL' THEN t."quantity" > 0
        WHEN 'CARRYOVER' THEN t."quantity" > 0
        WHEN 'MIGRATION' THEN t."quantity" > 0
        WHEN 'RESTITUTION' THEN t."quantity" > 0
        WHEN 'RESERVATION_RELEASE' THEN t."quantity" > 0
        WHEN 'RESERVATION' THEN t."quantity" < 0
        WHEN 'CONSUMPTION' THEN t."quantity" < 0
        WHEN 'EXPIRATION' THEN t."quantity" < 0
        WHEN 'CARRYOVER_OUT' THEN t."quantity" < 0
        WHEN 'ADJUSTMENT' THEN t."quantity" <> 0
        ELSE false
      END)

-- ledgerRequestCrossTenant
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

-- ledgerAdjustmentCrossTenant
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

-- ledgerCreatorCrossTenant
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

-- balanceAdjustmentRequestCrossTenant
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
