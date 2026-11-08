-- CreateEnum
CREATE TYPE "PermissionOverrideEffect" AS ENUM ('ALLOW', 'DENY');

-- CreateEnum
CREATE TYPE "TeamResponsibilityRequestStatus" AS ENUM ('PENDING', 'ACCEPTED', 'DECLINED', 'CANCELLED');

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "messagingEnabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "schoolHolidaysZone" TEXT;

-- CreateTable
CREATE TABLE "UserPermissionOverride" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "permission" TEXT NOT NULL,
    "effect" "PermissionOverrideEffect" NOT NULL DEFAULT 'DENY',
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserPermissionOverride_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SchoolHolidayPeriod" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "zone" TEXT NOT NULL,
    "startDate" TEXT NOT NULL,
    "endDate" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SchoolHolidayPeriod_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TeamResponsibilityRequest" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "fromManagerId" TEXT NOT NULL,
    "toManagerId" TEXT NOT NULL,
    "message" TEXT,
    "status" "TeamResponsibilityRequestStatus" NOT NULL DEFAULT 'PENDING',
    "decisionNote" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TeamResponsibilityRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "UserPermissionOverride_userId_idx" ON "UserPermissionOverride"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "UserPermissionOverride_userId_permission_key" ON "UserPermissionOverride"("userId", "permission");

-- CreateIndex
CREATE INDEX "SchoolHolidayPeriod_organizationId_startDate_endDate_idx" ON "SchoolHolidayPeriod"("organizationId", "startDate", "endDate");

-- CreateIndex
CREATE UNIQUE INDEX "SchoolHolidayPeriod_organizationId_name_startDate_key" ON "SchoolHolidayPeriod"("organizationId", "name", "startDate");

-- CreateIndex
CREATE INDEX "TeamResponsibilityRequest_organizationId_status_idx" ON "TeamResponsibilityRequest"("organizationId", "status");

-- CreateIndex
CREATE INDEX "TeamResponsibilityRequest_toManagerId_status_idx" ON "TeamResponsibilityRequest"("toManagerId", "status");

-- CreateIndex
CREATE INDEX "TeamResponsibilityRequest_fromManagerId_status_idx" ON "TeamResponsibilityRequest"("fromManagerId", "status");

-- AddForeignKey
ALTER TABLE "UserPermissionOverride" ADD CONSTRAINT "UserPermissionOverride_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserPermissionOverride" ADD CONSTRAINT "UserPermissionOverride_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SchoolHolidayPeriod" ADD CONSTRAINT "SchoolHolidayPeriod_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamResponsibilityRequest" ADD CONSTRAINT "TeamResponsibilityRequest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamResponsibilityRequest" ADD CONSTRAINT "TeamResponsibilityRequest_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamResponsibilityRequest" ADD CONSTRAINT "TeamResponsibilityRequest_fromManagerId_fkey" FOREIGN KEY ("fromManagerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamResponsibilityRequest" ADD CONSTRAINT "TeamResponsibilityRequest_toManagerId_fkey" FOREIGN KEY ("toManagerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- RenameIndex
ALTER INDEX "CloseoutRun_organization_id_idx" RENAME TO "CloseoutRun_organizationId_idx";

-- RenameIndex
ALTER INDEX "TeamEvent_organizationId_reminderOptionId_recurrence_startDate_" RENAME TO "TeamEvent_organizationId_reminderOptionId_recurrence_startD_idx";
