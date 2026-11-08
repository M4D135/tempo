-- CreateTable
CREATE TABLE "OrganizationFeatureConfig" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "values" JSONB NOT NULL DEFAULT '{}',
    "legacyDefaults" JSONB NOT NULL DEFAULT '{}',
    "disabledAt" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganizationFeatureConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TeamFeatureConfig" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "overrides" JSONB NOT NULL DEFAULT '{}',
    "disabledAt" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TeamFeatureConfig_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationFeatureConfig_organizationId_key" ON "OrganizationFeatureConfig"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "TeamFeatureConfig_teamId_key" ON "TeamFeatureConfig"("teamId");

-- CreateIndex
CREATE INDEX "TeamFeatureConfig_organizationId_idx" ON "TeamFeatureConfig"("organizationId");

-- AddForeignKey
ALTER TABLE "OrganizationFeatureConfig" ADD CONSTRAINT "OrganizationFeatureConfig_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamFeatureConfig" ADD CONSTRAINT "TeamFeatureConfig_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamFeatureConfig" ADD CONSTRAINT "TeamFeatureConfig_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;
