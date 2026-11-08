-- AlterTable
ALTER TABLE "User" ADD COLUMN     "notifyApprovals" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "notifyDecisions" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "notifyReminders" BOOLEAN NOT NULL DEFAULT true;
