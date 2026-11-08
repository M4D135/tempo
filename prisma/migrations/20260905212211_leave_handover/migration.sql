-- CreateEnum
CREATE TYPE "LeaveHandoverStatus" AS ENUM ('REQUESTED', 'ACCEPTED', 'DECLINED', 'INVALIDATED');

-- CreateTable
CREATE TABLE "LeaveHandover" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "backupUserId" TEXT NOT NULL,
    "status" "LeaveHandoverStatus" NOT NULL DEFAULT 'REQUESTED',
    "version" INTEGER NOT NULL DEFAULT 1,
    "startDate" TEXT NOT NULL,
    "endDate" TEXT NOT NULL,
    "startPart" "DayPart" NOT NULL,
    "endPart" "DayPart" NOT NULL,
    "handoverNote" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "respondedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LeaveHandover_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LeaveHandover_requestId_key" ON "LeaveHandover"("requestId");

-- CreateIndex
CREATE INDEX "LeaveHandover_organizationId_backupUserId_status_idx" ON "LeaveHandover"("organizationId", "backupUserId", "status");

-- AddForeignKey
ALTER TABLE "LeaveHandover" ADD CONSTRAINT "LeaveHandover_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeaveHandover" ADD CONSTRAINT "LeaveHandover_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "LeaveRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeaveHandover" ADD CONSTRAINT "LeaveHandover_backupUserId_fkey" FOREIGN KEY ("backupUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
