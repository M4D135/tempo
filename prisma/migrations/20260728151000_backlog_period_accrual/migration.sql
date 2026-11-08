ALTER TABLE "LeavePolicy"
  ADD COLUMN IF NOT EXISTS "validFrom" TEXT,
  ADD COLUMN IF NOT EXISTS "validTo" TEXT,
  ADD COLUMN IF NOT EXISTS "accrualRate" DECIMAL(8,2);

UPDATE "LeavePolicy" SET "validFrom" = '1970-01-01' WHERE "validFrom" IS NULL;

CREATE INDEX IF NOT EXISTS "LeavePolicy_leaveTypeId_validFrom_validTo_idx"
ON "LeavePolicy"("leaveTypeId", "validFrom", "validTo");
