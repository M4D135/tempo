-- Suppression applicative des comptes : l'identité personnelle est effacée
-- mais les historiques de congés, validations et soldes restent cohérents.
ALTER TABLE "User" ADD COLUMN "deletedAt" TIMESTAMP(3);

CREATE INDEX "User_organizationId_deletedAt_idx"
  ON "User"("organizationId", "deletedAt");
