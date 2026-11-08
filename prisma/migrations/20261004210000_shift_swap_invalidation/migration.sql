BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE "ShiftSwapRequest"
  ADD COLUMN "invalidationReason" TEXT,
  ADD COLUMN "invalidatedAt" TIMESTAMP(3),
  ADD CONSTRAINT "ShiftSwapRequest_invalidation_check" CHECK (
    ("invalidationReason" IS NULL AND "invalidatedAt" IS NULL)
    OR (status = 'STALE' AND "invalidationReason" IS NOT NULL AND "invalidationReason" IN ('STARTED', 'MODIFIED') AND "invalidatedAt" IS NOT NULL)
  );
COMMIT;
