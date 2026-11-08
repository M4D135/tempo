-- CreateEnum
CREATE TYPE "ShiftHandoverStatus" AS ENUM ('DRAFT', 'PUBLISHED');

-- AlterTable
ALTER TABLE "TeamAttendancePolicy" ADD COLUMN     "reminderDelayMinutes" INTEGER NOT NULL DEFAULT 30,
ADD COLUMN     "reminderEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "reminderManagerEscalationMinutes" INTEGER,
ADD COLUMN     "reminderQuietEndMinutes" INTEGER,
ADD COLUMN     "reminderQuietStartMinutes" INTEGER;

-- AlterTable
ALTER TABLE "TeamCycleAssignment" ADD COLUMN     "cycleCode" TEXT;

-- AlterTable
ALTER TABLE "TeamPlanningDraft" ADD COLUMN     "name" VARCHAR(100);

-- AlterTable
ALTER TABLE "TeamRotationApplication" ADD COLUMN     "cycleCode" TEXT;

-- AlterTable
ALTER TABLE "TeamShift" ADD COLUMN     "plannedBreaks" JSONB NOT NULL DEFAULT '[]';

-- AlterTable
ALTER TABLE "UserSkill" ADD COLUMN     "validity" JSONB,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "UserSkillRevision" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "skillId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "validity" JSONB,
    "changedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserSkillRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShiftHandover" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "workDate" TEXT NOT NULL,
    "slotCode" TEXT,
    "slotLabel" TEXT,
    "title" TEXT NOT NULL,
    "instructions" TEXT NOT NULL,
    "incidents" TEXT NOT NULL,
    "followUp" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" "ShiftHandoverStatus" NOT NULL DEFAULT 'DRAFT',
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "publishedAt" TIMESTAMP(3),

    CONSTRAINT "ShiftHandover_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShiftHandoverRevision" (
    "id" TEXT NOT NULL,
    "handoverId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "slotCode" TEXT,
    "slotLabel" TEXT,
    "title" TEXT NOT NULL,
    "instructions" TEXT NOT NULL,
    "incidents" TEXT NOT NULL,
    "followUp" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "publishedById" TEXT NOT NULL,

    CONSTRAINT "ShiftHandoverRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShiftHandoverRead" (
    "revisionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShiftHandoverRead_pkey" PRIMARY KEY ("revisionId","userId")
);

-- CreateIndex
CREATE INDEX "UserSkillRevision_organizationId_skillId_createdAt_idx" ON "UserSkillRevision"("organizationId", "skillId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "UserSkillRevision_userId_skillId_version_key" ON "UserSkillRevision"("userId", "skillId", "version");

-- CreateIndex
CREATE INDEX "ShiftHandover_organizationId_teamId_workDate_status_idx" ON "ShiftHandover"("organizationId", "teamId", "workDate", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ShiftHandoverRevision_handoverId_version_key" ON "ShiftHandoverRevision"("handoverId", "version");

-- CreateIndex
CREATE INDEX "ShiftHandoverRead_userId_readAt_idx" ON "ShiftHandoverRead"("userId", "readAt");

-- AddForeignKey
ALTER TABLE "UserSkillRevision" ADD CONSTRAINT "UserSkillRevision_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserSkillRevision" ADD CONSTRAINT "UserSkillRevision_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserSkillRevision" ADD CONSTRAINT "UserSkillRevision_skillId_fkey" FOREIGN KEY ("skillId") REFERENCES "Skill"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserSkillRevision" ADD CONSTRAINT "UserSkillRevision_changedById_fkey" FOREIGN KEY ("changedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftHandover" ADD CONSTRAINT "ShiftHandover_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftHandover" ADD CONSTRAINT "ShiftHandover_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftHandover" ADD CONSTRAINT "ShiftHandover_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftHandoverRevision" ADD CONSTRAINT "ShiftHandoverRevision_handoverId_fkey" FOREIGN KEY ("handoverId") REFERENCES "ShiftHandover"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftHandoverRevision" ADD CONSTRAINT "ShiftHandoverRevision_publishedById_fkey" FOREIGN KEY ("publishedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftHandoverRead" ADD CONSTRAINT "ShiftHandoverRead_revisionId_fkey" FOREIGN KEY ("revisionId") REFERENCES "ShiftHandoverRevision"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShiftHandoverRead" ADD CONSTRAINT "ShiftHandoverRead_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
