-- CreateEnum
CREATE TYPE "TeamPlanningMode" AS ENUM ('OFFICE', 'CYCLE');

-- CreateEnum
CREATE TYPE "TeamPlanningDraftStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "ShiftSwapStatus" AS ENUM ('PEER_PENDING', 'MANAGER_PENDING', 'APPROVED', 'DECLINED', 'CANCELLED', 'STALE');

-- CreateEnum
CREATE TYPE "AttendancePunchKind" AS ENUM ('IN', 'BREAK_START', 'BREAK_END', 'OUT');

-- CreateEnum
CREATE TYPE "AttendancePunchSource" AS ENUM ('WEB', 'DEVICE');

-- CreateEnum
CREATE TYPE "AttendanceCorrectionStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateTable
CREATE TABLE "TeamPlanningConfig" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "effectiveFrom" TEXT NOT NULL,
    "mode" "TeamPlanningMode" NOT NULL DEFAULT 'OFFICE',
    "timeZone" TEXT NOT NULL DEFAULT 'Europe/Paris',
    "settings" JSONB NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TeamPlanningConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TeamCycleAssignment" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "startDate" TEXT NOT NULL,
    "endDate" TEXT,
    "offset" INTEGER NOT NULL DEFAULT 0,
    "positionCode" TEXT NOT NULL,
    "slotCode" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TeamCycleAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TeamPlanningDraft" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "startDate" TEXT NOT NULL,
    "endDate" TEXT NOT NULL,
    "configVersion" INTEGER NOT NULL,
    "settingsSnapshot" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" "TeamPlanningDraftStatus" NOT NULL DEFAULT 'DRAFT',
    "createdById" TEXT NOT NULL,
    "publishedById" TEXT,
    "publishedAt" TIMESTAMP(3),
    "simulationHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TeamPlanningDraft_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TeamShift" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "draftId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "slotCode" TEXT NOT NULL,
    "positionCode" TEXT NOT NULL,
    "startMinute" INTEGER NOT NULL,
    "endMinute" INTEGER NOT NULL,
    "endDayOffset" INTEGER NOT NULL DEFAULT 0,
    "breakMinutes" INTEGER NOT NULL DEFAULT 0,
    "timeZone" TEXT NOT NULL DEFAULT 'Europe/Paris',
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "requiredSkillIds" JSONB NOT NULL DEFAULT '[]',
    "active" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TeamShift_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShiftSwapRequest" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "requesterId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "offeredShiftId" TEXT NOT NULL,
    "requestedShiftId" TEXT NOT NULL,
    "offeredShiftVersion" INTEGER NOT NULL,
    "requestedShiftVersion" INTEGER NOT NULL,
    "status" "ShiftSwapStatus" NOT NULL DEFAULT 'PEER_PENDING',
    "version" INTEGER NOT NULL DEFAULT 1,
    "message" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "peerRespondedAt" TIMESTAMP(3),
    "decidedAt" TIMESTAMP(3),
    "decidedById" TEXT,

    CONSTRAINT "ShiftSwapRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TeamAttendancePolicy" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "effectiveFrom" TEXT NOT NULL,
    "timeZone" TEXT NOT NULL DEFAULT 'Europe/Paris',
    "attendanceEnabled" BOOLEAN NOT NULL DEFAULT false,
    "webClockEnabled" BOOLEAN NOT NULL DEFAULT false,
    "deviceClockEnabled" BOOLEAN NOT NULL DEFAULT false,
    "workDayStartMinutes" INTEGER NOT NULL DEFAULT 0,
    "attendanceToleranceMinutes" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TeamAttendancePolicy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AttendancePunch" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "AttendancePunchKind" NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "workDate" TEXT NOT NULL,
    "timeZone" TEXT NOT NULL,
    "source" "AttendancePunchSource" NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "policyId" TEXT NOT NULL,
    "deviceId" TEXT,

    CONSTRAINT "AttendancePunch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AttendanceCorrection" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "workDate" TEXT NOT NULL,
    "timeZone" TEXT NOT NULL,
    "proposedPunches" JSONB NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "AttendanceCorrectionStatus" NOT NULL DEFAULT 'PENDING',
    "requestedById" TEXT NOT NULL,
    "reviewedById" TEXT,
    "reviewComment" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sourceFingerprint" TEXT NOT NULL,

    CONSTRAINT "AttendanceCorrection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AttendanceDayApproval" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "workDate" TEXT NOT NULL,
    "sourceFingerprint" TEXT NOT NULL,
    "approvedMinutes" INTEGER NOT NULL,
    "approvedById" TEXT NOT NULL,
    "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "AttendanceDayApproval_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TimeClockDevice" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamIds" JSONB NOT NULL,
    "label" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "lastSeenAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TimeClockDevice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TimeClockBadge" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "badgeHash" TEXT NOT NULL,
    "label" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TimeClockBadge_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TeamPlanningConfig_organizationId_teamId_effectiveFrom_idx" ON "TeamPlanningConfig"("organizationId", "teamId", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "TeamPlanningConfig_teamId_version_key" ON "TeamPlanningConfig"("teamId", "version");

-- CreateIndex
CREATE INDEX "TeamCycleAssignment_organizationId_teamId_startDate_endDate_idx" ON "TeamCycleAssignment"("organizationId", "teamId", "startDate", "endDate");

-- CreateIndex
CREATE INDEX "TeamCycleAssignment_userId_startDate_endDate_idx" ON "TeamCycleAssignment"("userId", "startDate", "endDate");

-- CreateIndex
CREATE INDEX "TeamPlanningDraft_organizationId_teamId_status_startDate_en_idx" ON "TeamPlanningDraft"("organizationId", "teamId", "status", "startDate", "endDate");

-- CreateIndex
CREATE INDEX "TeamShift_organizationId_teamId_date_active_idx" ON "TeamShift"("organizationId", "teamId", "date", "active");

-- CreateIndex
CREATE INDEX "TeamShift_organizationId_userId_startsAt_endsAt_active_idx" ON "TeamShift"("organizationId", "userId", "startsAt", "endsAt", "active");

-- CreateIndex
CREATE INDEX "TeamShift_draftId_idx" ON "TeamShift"("draftId");

-- CreateIndex
CREATE INDEX "ShiftSwapRequest_organizationId_teamId_status_idx" ON "ShiftSwapRequest"("organizationId", "teamId", "status");

-- CreateIndex
CREATE INDEX "ShiftSwapRequest_requesterId_status_idx" ON "ShiftSwapRequest"("requesterId", "status");

-- CreateIndex
CREATE INDEX "ShiftSwapRequest_recipientId_status_idx" ON "ShiftSwapRequest"("recipientId", "status");

-- CreateIndex
CREATE INDEX "ShiftSwapRequest_offeredShiftId_requestedShiftId_idx" ON "ShiftSwapRequest"("offeredShiftId", "requestedShiftId");

-- CreateIndex
CREATE INDEX "TeamAttendancePolicy_organizationId_teamId_effectiveFrom_idx" ON "TeamAttendancePolicy"("organizationId", "teamId", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "TeamAttendancePolicy_teamId_version_key" ON "TeamAttendancePolicy"("teamId", "version");

-- CreateIndex
CREATE INDEX "AttendancePunch_organizationId_teamId_userId_workDate_idx" ON "AttendancePunch"("organizationId", "teamId", "userId", "workDate");

-- CreateIndex
CREATE INDEX "AttendancePunch_organizationId_userId_occurredAt_idx" ON "AttendancePunch"("organizationId", "userId", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "AttendancePunch_organizationId_sourceKey_key" ON "AttendancePunch"("organizationId", "sourceKey");

-- CreateIndex
CREATE INDEX "AttendanceCorrection_organizationId_teamId_userId_workDate__idx" ON "AttendanceCorrection"("organizationId", "teamId", "userId", "workDate", "status");

-- CreateIndex
CREATE INDEX "AttendanceCorrection_organizationId_status_createdAt_idx" ON "AttendanceCorrection"("organizationId", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AttendanceDayApproval_organizationId_teamId_userId_workDate_key" ON "AttendanceDayApproval"("organizationId", "teamId", "userId", "workDate");

-- CreateIndex
CREATE UNIQUE INDEX "TimeClockDevice_tokenHash_key" ON "TimeClockDevice"("tokenHash");

-- CreateIndex
CREATE INDEX "TimeClockDevice_organizationId_active_idx" ON "TimeClockDevice"("organizationId", "active");

-- CreateIndex
CREATE INDEX "TimeClockBadge_organizationId_teamId_userId_idx" ON "TimeClockBadge"("organizationId", "teamId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "TimeClockBadge_organizationId_teamId_badgeHash_key" ON "TimeClockBadge"("organizationId", "teamId", "badgeHash");

-- AddForeignKey
ALTER TABLE "TeamPlanningConfig" ADD CONSTRAINT "TeamPlanningConfig_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamPlanningConfig" ADD CONSTRAINT "TeamPlanningConfig_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamPlanningConfig" ADD CONSTRAINT "TeamPlanningConfig_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamCycleAssignment" ADD CONSTRAINT "TeamCycleAssignment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamCycleAssignment" ADD CONSTRAINT "TeamCycleAssignment_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamCycleAssignment" ADD CONSTRAINT "TeamCycleAssignment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamPlanningDraft" ADD CONSTRAINT "TeamPlanningDraft_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamPlanningDraft" ADD CONSTRAINT "TeamPlanningDraft_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamPlanningDraft" ADD CONSTRAINT "TeamPlanningDraft_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamPlanningDraft" ADD CONSTRAINT "TeamPlanningDraft_publishedById_fkey" FOREIGN KEY ("publishedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamShift" ADD CONSTRAINT "TeamShift_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamShift" ADD CONSTRAINT "TeamShift_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamShift" ADD CONSTRAINT "TeamShift_draftId_fkey" FOREIGN KEY ("draftId") REFERENCES "TeamPlanningDraft"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamShift" ADD CONSTRAINT "TeamShift_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftSwapRequest" ADD CONSTRAINT "ShiftSwapRequest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftSwapRequest" ADD CONSTRAINT "ShiftSwapRequest_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftSwapRequest" ADD CONSTRAINT "ShiftSwapRequest_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftSwapRequest" ADD CONSTRAINT "ShiftSwapRequest_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftSwapRequest" ADD CONSTRAINT "ShiftSwapRequest_offeredShiftId_fkey" FOREIGN KEY ("offeredShiftId") REFERENCES "TeamShift"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftSwapRequest" ADD CONSTRAINT "ShiftSwapRequest_requestedShiftId_fkey" FOREIGN KEY ("requestedShiftId") REFERENCES "TeamShift"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftSwapRequest" ADD CONSTRAINT "ShiftSwapRequest_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamAttendancePolicy" ADD CONSTRAINT "TeamAttendancePolicy_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamAttendancePolicy" ADD CONSTRAINT "TeamAttendancePolicy_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamAttendancePolicy" ADD CONSTRAINT "TeamAttendancePolicy_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendancePunch" ADD CONSTRAINT "AttendancePunch_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendancePunch" ADD CONSTRAINT "AttendancePunch_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendancePunch" ADD CONSTRAINT "AttendancePunch_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendancePunch" ADD CONSTRAINT "AttendancePunch_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "TeamAttendancePolicy"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendancePunch" ADD CONSTRAINT "AttendancePunch_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "TimeClockDevice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendanceCorrection" ADD CONSTRAINT "AttendanceCorrection_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendanceCorrection" ADD CONSTRAINT "AttendanceCorrection_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendanceCorrection" ADD CONSTRAINT "AttendanceCorrection_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendanceCorrection" ADD CONSTRAINT "AttendanceCorrection_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendanceCorrection" ADD CONSTRAINT "AttendanceCorrection_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendanceDayApproval" ADD CONSTRAINT "AttendanceDayApproval_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendanceDayApproval" ADD CONSTRAINT "AttendanceDayApproval_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendanceDayApproval" ADD CONSTRAINT "AttendanceDayApproval_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttendanceDayApproval" ADD CONSTRAINT "AttendanceDayApproval_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TimeClockDevice" ADD CONSTRAINT "TimeClockDevice_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TimeClockDevice" ADD CONSTRAINT "TimeClockDevice_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TimeClockBadge" ADD CONSTRAINT "TimeClockBadge_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TimeClockBadge" ADD CONSTRAINT "TimeClockBadge_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TimeClockBadge" ADD CONSTRAINT "TimeClockBadge_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
