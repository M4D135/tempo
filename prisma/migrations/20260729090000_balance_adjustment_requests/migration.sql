-- Workflow séparé des congés : un collaborateur demande une correction,
-- son manager la décide, puis une seule écriture est postée au grand livre.
CREATE TYPE "BalanceAdjustmentRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

CREATE TABLE "BalanceAdjustmentRequest" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "requesterId" TEXT NOT NULL,
    "leaveTypeId" TEXT NOT NULL,
    "effectiveDate" TEXT NOT NULL,
    "quantity" DECIMAL(8,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "BalanceAdjustmentRequestStatus" NOT NULL DEFAULT 'PENDING',
    "approverUserId" TEXT NOT NULL,
    "delegatedFromUserId" TEXT,
    "decidedById" TEXT,
    "decisionComment" TEXT,
    "decidedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "clientRequestId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BalanceAdjustmentRequest_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "LeaveBalanceTransaction"
ADD COLUMN "adjustmentRequestId" TEXT,
ADD COLUMN "sourceKey" TEXT;

CREATE UNIQUE INDEX "BalanceAdjustmentRequest_requesterId_clientRequestId_key"
ON "BalanceAdjustmentRequest"("requesterId", "clientRequestId");

CREATE INDEX "BalanceAdjustmentRequest_organizationId_status_idx"
ON "BalanceAdjustmentRequest"("organizationId", "status");

CREATE INDEX "BalanceAdjustmentRequest_requesterId_createdAt_idx"
ON "BalanceAdjustmentRequest"("requesterId", "createdAt");

CREATE INDEX "BalanceAdjustmentRequest_approverUserId_status_idx"
ON "BalanceAdjustmentRequest"("approverUserId", "status");

CREATE UNIQUE INDEX "LeaveBalanceTransaction_adjustmentRequestId_key"
ON "LeaveBalanceTransaction"("adjustmentRequestId");

CREATE UNIQUE INDEX "LeaveBalanceTransaction_sourceKey_key"
ON "LeaveBalanceTransaction"("sourceKey");

ALTER TABLE "BalanceAdjustmentRequest"
ADD CONSTRAINT "BalanceAdjustmentRequest_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "BalanceAdjustmentRequest"
ADD CONSTRAINT "BalanceAdjustmentRequest_requesterId_fkey"
FOREIGN KEY ("requesterId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "BalanceAdjustmentRequest"
ADD CONSTRAINT "BalanceAdjustmentRequest_leaveTypeId_fkey"
FOREIGN KEY ("leaveTypeId") REFERENCES "LeaveType"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "BalanceAdjustmentRequest"
ADD CONSTRAINT "BalanceAdjustmentRequest_approverUserId_fkey"
FOREIGN KEY ("approverUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "BalanceAdjustmentRequest"
ADD CONSTRAINT "BalanceAdjustmentRequest_decidedById_fkey"
FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "LeaveBalanceTransaction"
ADD CONSTRAINT "LeaveBalanceTransaction_adjustmentRequestId_fkey"
FOREIGN KEY ("adjustmentRequestId") REFERENCES "BalanceAdjustmentRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Les employés et managers peuvent demander une correction pour eux-mêmes.
-- La responsabilité de décision reste exclusivement dans le profil Manager :
-- un administrateur applicatif n'est pas implicitement chef d'équipe.
UPDATE "AclRole"
SET
  "permissions" = (
    SELECT COALESCE(JSONB_AGG(DISTINCT permission), '[]'::jsonb)
    FROM JSONB_ARRAY_ELEMENTS(
      "AclRole"."permissions"
      || '["balance.adjustment.request.self"]'::jsonb
    ) AS permission
  ),
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "isSystem" = TRUE
  AND "sortOrder" IN (0, 100, 200);

UPDATE "AclRole"
SET
  "permissions" = (
    SELECT COALESCE(JSONB_AGG(DISTINCT permission), '[]'::jsonb)
    FROM JSONB_ARRAY_ELEMENTS(
      "AclRole"."permissions"
      || '["balance.adjustment.approve.team"]'::jsonb
    ) AS permission
  ),
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "isSystem" = TRUE
  AND "sortOrder" = 100;

UPDATE "AclRole"
SET
  "permissions" = "permissions" - 'balance.adjustment.approve.team',
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "isSystem" = TRUE
  AND "sortOrder" = 0;
