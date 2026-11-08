-- CreateEnum
CREATE TYPE "CloseoutStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED');

-- CreateTable
CREATE TABLE "CloseoutRun" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "status" "CloseoutStatus" NOT NULL DEFAULT 'PENDING',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "actorId" TEXT,
    "result" JSONB,

    CONSTRAINT "CloseoutRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CloseoutRun_organizationId_year_key" ON "CloseoutRun"("organizationId", "year");
CREATE INDEX "CloseoutRun_organization_id_idx" ON "CloseoutRun"("organizationId");

-- AddForeignKey
ALTER TABLE "CloseoutRun" ADD CONSTRAINT "CloseoutRun_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AlterTable : verrou de période sur les comptes
ALTER TABLE "LeaveBalanceAccount" ADD COLUMN "locked" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "LeaveBalanceAccount" ADD COLUMN "lockedAt" TIMESTAMP(3);
