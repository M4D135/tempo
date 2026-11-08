-- AlterTable User : suivi de l'offboarding
ALTER TABLE "User" ADD COLUMN "offboardingProcessedAt" TIMESTAMP(3);

-- AlterTable LeaveBalanceAccount : gel d'offboarding
ALTER TABLE "LeaveBalanceAccount" ADD COLUMN "frozen" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "LeaveBalanceAccount" ADD COLUMN "frozenAt" TIMESTAMP(3);
