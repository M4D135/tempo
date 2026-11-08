-- Programmes de recharge : crédits récurrents planifiés (OFF par défaut).
-- Additif : aucune table existante modifiée.

CREATE TYPE "RechargeProgramStatus" AS ENUM ('ACTIVE', 'PAUSED');

CREATE TABLE "RechargeProgram" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "leaveTypeId" TEXT NOT NULL,
  "cadence" TEXT NOT NULL,
  "firstDate" TEXT NOT NULL,
  "endDate" TEXT,
  "dayOfMonth" INTEGER,
  "monthOfYear" INTEGER,
  "quantity" DECIMAL(6,2) NOT NULL,
  "scope" TEXT NOT NULL,
  "teamId" TEXT,
  "userIds" JSONB,
  "status" "RechargeProgramStatus" NOT NULL DEFAULT 'PAUSED',
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "RechargeProgram_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RechargeRun" (
  "id" TEXT NOT NULL,
  "programId" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "occurrenceDate" TEXT NOT NULL,
  "programVersion" INTEGER NOT NULL,
  "status" TEXT NOT NULL,
  "posted" INTEGER NOT NULL DEFAULT 0,
  "skipped" INTEGER NOT NULL DEFAULT 0,
  "failed" INTEGER NOT NULL DEFAULT 0,
  "executedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "RechargeRun_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "RechargeProgram_organizationId_status_idx" ON "RechargeProgram"("organizationId", "status");
CREATE INDEX "RechargeProgram_organizationId_leaveTypeId_idx" ON "RechargeProgram"("organizationId", "leaveTypeId");
CREATE INDEX "RechargeRun_organizationId_occurrenceDate_idx" ON "RechargeRun"("organizationId", "occurrenceDate");
CREATE UNIQUE INDEX "RechargeRun_programId_occurrenceDate_key" ON "RechargeRun"("programId", "occurrenceDate");

ALTER TABLE "RechargeProgram" ADD CONSTRAINT "RechargeProgram_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RechargeProgram" ADD CONSTRAINT "RechargeProgram_leaveTypeId_fkey"
  FOREIGN KEY ("leaveTypeId") REFERENCES "LeaveType"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RechargeRun" ADD CONSTRAINT "RechargeRun_programId_fkey"
  FOREIGN KEY ("programId") REFERENCES "RechargeProgram"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RechargeRun" ADD CONSTRAINT "RechargeRun_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
