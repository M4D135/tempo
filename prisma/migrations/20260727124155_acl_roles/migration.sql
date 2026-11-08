-- DropForeignKey
ALTER TABLE "CalendarSubscription" DROP CONSTRAINT "CalendarSubscription_organizationId_fkey";

-- DropForeignKey
ALTER TABLE "CalendarSubscription" DROP CONSTRAINT "CalendarSubscription_userId_fkey";

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "isSuperAdmin" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "AclRole" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "icon" TEXT NOT NULL DEFAULT 'shield',
    "color" TEXT NOT NULL DEFAULT '#5B5BD6',
    "permissions" JSONB NOT NULL DEFAULT '[]',
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 100,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AclRole_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserAclRole" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "roleId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserAclRole_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AclRole_organizationId_idx" ON "AclRole"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "AclRole_organizationId_name_key" ON "AclRole"("organizationId", "name");

-- CreateIndex
CREATE INDEX "UserAclRole_userId_idx" ON "UserAclRole"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "UserAclRole_userId_roleId_key" ON "UserAclRole"("userId", "roleId");

-- AddForeignKey
ALTER TABLE "CalendarSubscription" ADD CONSTRAINT "CalendarSubscription_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CalendarSubscription" ADD CONSTRAINT "CalendarSubscription_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AclRole" ADD CONSTRAINT "AclRole_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserAclRole" ADD CONSTRAINT "UserAclRole_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserAclRole" ADD CONSTRAINT "UserAclRole_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "AclRole"("id") ON DELETE CASCADE ON UPDATE CASCADE;
