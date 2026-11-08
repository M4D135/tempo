-- AlterTable
ALTER TABLE "TeamCycleAssignment" ADD COLUMN     "rotationApplicationId" TEXT;

-- CreateTable
CREATE TABLE "TeamRotationGroup" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "normalizedName" VARCHAR(60) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TeamRotationGroup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TeamRotationGroupMember" (
    "groupId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,

    CONSTRAINT "TeamRotationGroupMember_pkey" PRIMARY KEY ("groupId","userId")
);

-- CreateTable
CREATE TABLE "TeamRotationApplication" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "groupVersion" INTEGER NOT NULL,
    "configVersion" INTEGER NOT NULL,
    "startDate" TEXT NOT NULL,
    "endDate" TEXT,
    "firstCycleDay" INTEGER NOT NULL,
    "offset" INTEGER NOT NULL,
    "positionCode" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TeamRotationApplication_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TeamRotationGroup_organizationId_teamId_active_idx" ON "TeamRotationGroup"("organizationId", "teamId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "TeamRotationGroup_teamId_normalizedName_key" ON "TeamRotationGroup"("teamId", "normalizedName");

-- CreateIndex
CREATE INDEX "TeamRotationGroupMember_userId_idx" ON "TeamRotationGroupMember"("userId");

-- CreateIndex
CREATE INDEX "TeamRotationApplication_organizationId_teamId_createdAt_idx" ON "TeamRotationApplication"("organizationId", "teamId", "createdAt");

-- CreateIndex
CREATE INDEX "TeamRotationApplication_groupId_createdAt_idx" ON "TeamRotationApplication"("groupId", "createdAt");

-- CreateIndex
CREATE INDEX "TeamCycleAssignment_rotationApplicationId_idx" ON "TeamCycleAssignment"("rotationApplicationId");

-- AddForeignKey
ALTER TABLE "TeamCycleAssignment" ADD CONSTRAINT "TeamCycleAssignment_rotationApplicationId_fkey" FOREIGN KEY ("rotationApplicationId") REFERENCES "TeamRotationApplication"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamRotationGroup" ADD CONSTRAINT "TeamRotationGroup_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamRotationGroup" ADD CONSTRAINT "TeamRotationGroup_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamRotationGroupMember" ADD CONSTRAINT "TeamRotationGroupMember_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "TeamRotationGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamRotationGroupMember" ADD CONSTRAINT "TeamRotationGroupMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamRotationApplication" ADD CONSTRAINT "TeamRotationApplication_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamRotationApplication" ADD CONSTRAINT "TeamRotationApplication_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamRotationApplication" ADD CONSTRAINT "TeamRotationApplication_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "TeamRotationGroup"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamRotationApplication" ADD CONSTRAINT "TeamRotationApplication_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
