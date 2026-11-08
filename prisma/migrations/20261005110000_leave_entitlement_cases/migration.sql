-- Dossiers de droits : report maladie et fractionnement à décision humaine.
CREATE TYPE "LeaveEntitlementKind" AS ENUM ('SICK_CARRYOVER', 'SPLITTING');
CREATE TYPE "LeaveEntitlementStatus" AS ENUM ('OPEN', 'CREDITED', 'NO_CREDIT', 'CANCELLED');

CREATE TABLE "LeaveEntitlementCase" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "leaveTypeId" TEXT NOT NULL,
    "kind" "LeaveEntitlementKind" NOT NULL,
    "status" "LeaveEntitlementStatus" NOT NULL DEFAULT 'OPEN',
    "version" INTEGER NOT NULL DEFAULT 1,
    "clientRequestId" TEXT NOT NULL,
    "sourcePeriodStart" TEXT NOT NULL,
    "quantity" DECIMAL(8,2) NOT NULL,
    "basis" TEXT NOT NULL,
    "returnDate" TEXT,
    "informationDate" TEXT,
    "deadlineDate" TEXT,
    "rightsAlreadyCarried" BOOLEAN,
    "rulesSnapshot" JSONB,
    "creditSourceKey" TEXT,
    "creditedPeriodStart" TEXT,
    "createdById" TEXT NOT NULL,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionComment" TEXT,
    "cancelledById" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LeaveEntitlementCase_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LeaveEntitlementCase_version_check" CHECK ("version" > 0),
    CONSTRAINT "LeaveEntitlementCase_clientRequestId_check" CHECK ("clientRequestId" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
    CONSTRAINT "LeaveEntitlementCase_sourcePeriodStart_valid_check" CHECK (public.tempo_valid_civil_date("sourcePeriodStart")),
    CONSTRAINT "LeaveEntitlementCase_quantity_check" CHECK ("quantity" > 0 AND "quantity" <= 366 AND ("quantity" * 2) = trunc("quantity" * 2)),
    CONSTRAINT "LeaveEntitlementCase_basis_check" CHECK (char_length("basis") BETWEEN 1 AND 1000),
    CONSTRAINT "LeaveEntitlementCase_returnDate_valid_check" CHECK ("returnDate" IS NULL OR public.tempo_valid_civil_date("returnDate")),
    CONSTRAINT "LeaveEntitlementCase_informationDate_valid_check" CHECK ("informationDate" IS NULL OR public.tempo_valid_civil_date("informationDate")),
    CONSTRAINT "LeaveEntitlementCase_deadlineDate_valid_check" CHECK ("deadlineDate" IS NULL OR public.tempo_valid_civil_date("deadlineDate")),
    CONSTRAINT "LeaveEntitlementCase_creditedPeriodStart_valid_check" CHECK ("creditedPeriodStart" IS NULL OR public.tempo_valid_civil_date("creditedPeriodStart")),
    CONSTRAINT "LeaveEntitlementCase_decisionComment_check" CHECK ("decisionComment" IS NULL OR char_length("decisionComment") BETWEEN 0 AND 1000),
    CONSTRAINT "LeaveEntitlementCase_status_coherence_check" CHECK (
      ("status" = 'OPEN' AND "decidedById" IS NULL AND "decidedAt" IS NULL AND "decisionComment" IS NULL AND "cancelledById" IS NULL AND "cancelledAt" IS NULL AND "creditSourceKey" IS NULL AND "creditedPeriodStart" IS NULL)
      OR ("status" = 'CREDITED' AND "decidedById" IS NOT NULL AND "decidedAt" IS NOT NULL AND "rulesSnapshot" IS NOT NULL AND "creditSourceKey" IS NOT NULL AND "creditedPeriodStart" IS NOT NULL AND "cancelledById" IS NULL AND "cancelledAt" IS NULL)
      OR ("status" = 'NO_CREDIT' AND "decidedById" IS NOT NULL AND "decidedAt" IS NOT NULL AND "creditSourceKey" IS NULL AND "creditedPeriodStart" IS NULL AND "cancelledById" IS NULL AND "cancelledAt" IS NULL)
      OR ("status" = 'CANCELLED' AND "cancelledById" IS NOT NULL AND "cancelledAt" IS NOT NULL AND "decidedById" IS NULL AND "decidedAt" IS NULL AND "decisionComment" IS NULL)
    )
);

CREATE UNIQUE INDEX "LeaveEntitlementCase_organizationId_clientRequestId_key" ON "LeaveEntitlementCase"("organizationId", "clientRequestId");
CREATE UNIQUE INDEX "LeaveEntitlementCase_creditSourceKey_key" ON "LeaveEntitlementCase"("creditSourceKey");
CREATE INDEX "LeaveEntitlementCase_organizationId_status_createdAt_idx" ON "LeaveEntitlementCase"("organizationId", "status", "createdAt");
CREATE INDEX "LeaveEntitlementCase_person_type_source_idx" ON "LeaveEntitlementCase"("organizationId", "userId", "leaveTypeId", "sourcePeriodStart");
CREATE UNIQUE INDEX "LeaveEntitlementCase_splitting_source_key" ON "LeaveEntitlementCase"("organizationId", "userId", "leaveTypeId", "sourcePeriodStart") WHERE "status" = 'CREDITED' AND "kind" = 'SPLITTING';

ALTER TABLE "LeaveEntitlementCase"
ADD CONSTRAINT "LeaveEntitlementCase_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "LeaveEntitlementCase"
ADD CONSTRAINT "LeaveEntitlementCase_userId_fkey"
FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "LeaveEntitlementCase"
ADD CONSTRAINT "LeaveEntitlementCase_leaveTypeId_fkey"
FOREIGN KEY ("leaveTypeId") REFERENCES "LeaveType"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "LeaveEntitlementCase"
ADD CONSTRAINT "LeaveEntitlementCase_createdById_fkey"
FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "LeaveEntitlementCase"
ADD CONSTRAINT "LeaveEntitlementCase_decidedById_fkey"
FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "LeaveEntitlementCase"
ADD CONSTRAINT "LeaveEntitlementCase_cancelledById_fkey"
FOREIGN KEY ("cancelledById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Droits des dossiers de droits
WITH candidates AS (
  SELECT role.id, role."organizationId", role.permissions,
    (SELECT jsonb_agg(permission ORDER BY permission)
       FROM jsonb_array_elements('["leaveentitlement.manage","leaveentitlement.decide"]'::jsonb) AS permission
      WHERE NOT role.permissions @> jsonb_build_array(permission)) AS added
  FROM "AclRole" role
  WHERE role."isSystem" = TRUE AND role."sortOrder" = 0
    AND role.kind = 'APP' AND jsonb_typeof(role.permissions) = 'array'
), updated AS (
  UPDATE "AclRole" role
     SET permissions = role.permissions || candidates.added,
         "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    FROM candidates
   WHERE role.id = candidates.id AND candidates.added IS NOT NULL
  RETURNING role.id, role."organizationId", candidates.added
)
INSERT INTO "AuditEvent" (id, "organizationId", action, "subjectType", "subjectId", data, "createdAt")
SELECT 'migration:20261005110000:' || id, "organizationId", 'acl_role.permissions_migrated',
       'acl_role', id, jsonb_build_object('added', added, 'migration', '20261005110000_leave_entitlement_cases'),
       CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
FROM updated;
