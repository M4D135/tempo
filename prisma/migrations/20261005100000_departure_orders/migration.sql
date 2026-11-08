-- Ordre des départs : décision humaine consignée, sans calcul ni notification.
CREATE TYPE "DepartureOrderStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');

CREATE TABLE "DepartureOrder" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "periodStart" TEXT NOT NULL,
    "periodEnd" TEXT NOT NULL,
    "status" "DepartureOrderStatus" NOT NULL DEFAULT 'DRAFT',
    "version" INTEGER NOT NULL DEFAULT 1,
    "clientRequestId" TEXT NOT NULL,
    "criteria" TEXT NOT NULL,
    "consultationReference" TEXT,
    "rulesSnapshot" JSONB,
    "createdById" TEXT NOT NULL,
    "publishedById" TEXT,
    "publishedAt" TIMESTAMP(3),
    "archivedById" TEXT,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DepartureOrder_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DepartureOrder_version_check" CHECK ("version" > 0),
    CONSTRAINT "DepartureOrder_clientRequestId_check" CHECK ("clientRequestId" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
    CONSTRAINT "DepartureOrder_criteria_check" CHECK (char_length("criteria") BETWEEN 1 AND 2000),
    CONSTRAINT "DepartureOrder_consultationReference_check" CHECK ("consultationReference" IS NULL OR char_length("consultationReference") BETWEEN 1 AND 300),
    CONSTRAINT "DepartureOrder_period_valid_check" CHECK (
      public.tempo_valid_civil_date("periodStart")
      AND public.tempo_valid_civil_date("periodEnd")
      AND "periodStart" <= "periodEnd"
      AND (CASE WHEN public.tempo_valid_civil_date("periodStart") AND public.tempo_valid_civil_date("periodEnd") THEN ("periodEnd"::date - "periodStart"::date) ELSE 367 END) <= 366
    ),
    CONSTRAINT "DepartureOrder_status_coherence_check" CHECK (
      ("status" = 'DRAFT' AND "publishedById" IS NULL AND "publishedAt" IS NULL AND "rulesSnapshot" IS NULL)
      OR ("status" = 'PUBLISHED' AND "publishedById" IS NOT NULL AND "publishedAt" IS NOT NULL AND "rulesSnapshot" IS NOT NULL)
      OR ("status" = 'ARCHIVED' AND "archivedById" IS NOT NULL AND "archivedAt" IS NOT NULL)
    )
);

CREATE TABLE "DepartureOrderEntry" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "leaveRequestId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "informedOn" TEXT,
    "informedById" TEXT,
    "informedRecordedAt" TIMESTAMP(3),

    CONSTRAINT "DepartureOrderEntry_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DepartureOrderEntry_position_check" CHECK ("position" > 0),
    CONSTRAINT "DepartureOrderEntry_informedOn_valid_check" CHECK ("informedOn" IS NULL OR public.tempo_valid_civil_date("informedOn")),
    CONSTRAINT "DepartureOrderEntry_informed_coherence_check" CHECK (
      ("informedOn" IS NULL AND "informedById" IS NULL AND "informedRecordedAt" IS NULL)
      OR ("informedOn" IS NOT NULL AND "informedById" IS NOT NULL AND "informedRecordedAt" IS NOT NULL)
    )
);

CREATE UNIQUE INDEX "DepartureOrder_organizationId_clientRequestId_key" ON "DepartureOrder"("organizationId", "clientRequestId");
CREATE INDEX "DepartureOrder_organizationId_teamId_periodStart_idx" ON "DepartureOrder"("organizationId", "teamId", "periodStart");
CREATE INDEX "DepartureOrder_organizationId_status_createdAt_idx" ON "DepartureOrder"("organizationId", "status", "createdAt");
CREATE UNIQUE INDEX "DepartureOrderEntry_orderId_leaveRequestId_key" ON "DepartureOrderEntry"("orderId", "leaveRequestId");
CREATE UNIQUE INDEX "DepartureOrderEntry_orderId_position_key" ON "DepartureOrderEntry"("orderId", "position");

ALTER TABLE "DepartureOrder"
ADD CONSTRAINT "DepartureOrder_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "DepartureOrder"
ADD CONSTRAINT "DepartureOrder_teamId_fkey"
FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "DepartureOrder"
ADD CONSTRAINT "DepartureOrder_createdById_fkey"
FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "DepartureOrder"
ADD CONSTRAINT "DepartureOrder_publishedById_fkey"
FOREIGN KEY ("publishedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "DepartureOrder"
ADD CONSTRAINT "DepartureOrder_archivedById_fkey"
FOREIGN KEY ("archivedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "DepartureOrderEntry"
ADD CONSTRAINT "DepartureOrderEntry_orderId_fkey"
FOREIGN KEY ("orderId") REFERENCES "DepartureOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DepartureOrderEntry"
ADD CONSTRAINT "DepartureOrderEntry_leaveRequestId_fkey"
FOREIGN KEY ("leaveRequestId") REFERENCES "LeaveRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DepartureOrderEntry"
ADD CONSTRAINT "DepartureOrderEntry_informedById_fkey"
FOREIGN KEY ("informedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Droit de consignation : accorder aux profils système d’administration existants.
WITH candidates AS (
  SELECT role.id, role."organizationId", role.permissions,
    (SELECT jsonb_agg(permission ORDER BY permission)
       FROM jsonb_array_elements('["departureorder.manage"]'::jsonb) AS permission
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
SELECT 'migration:20261005100000:' || id, "organizationId", 'acl_role.permissions_migrated',
       'acl_role', id, jsonb_build_object('added', added, 'migration', '20261005100000_departure_orders'),
       CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
FROM updated;
