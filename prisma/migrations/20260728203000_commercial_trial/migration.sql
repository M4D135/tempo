-- Fondation commerciale par tenant. INTERNAL maintient sans changement toutes
-- les organisations déjà déployées et les instances auto-hébergées.
CREATE TYPE "OrganizationAccessMode" AS ENUM ('INTERNAL', 'TRIAL', 'ACTIVE', 'SUSPENDED');

ALTER TABLE "Organization"
ADD COLUMN "accessMode" "OrganizationAccessMode" NOT NULL DEFAULT 'INTERNAL',
ADD COLUMN "trialStartedAt" TIMESTAMP(3),
ADD COLUMN "trialEndsAt" TIMESTAMP(3);

-- Les demandes d'essai précèdent le tenant : aucune clé étrangère vers
-- Organization et aucune activation automatique depuis ce formulaire public.
CREATE TYPE "TrialRequestStatus" AS ENUM ('NEW', 'CONTACTED', 'ACTIVATED', 'CLOSED');

CREATE TABLE "TrialRequest" (
    "id" TEXT NOT NULL,
    "firstName" TEXT NOT NULL,
    "lastName" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "company" TEXT NOT NULL,
    "teamSize" TEXT NOT NULL,
    "message" TEXT,
    "requestedSlug" TEXT,
    "consentedAt" TIMESTAMP(3) NOT NULL,
    "status" "TrialRequestStatus" NOT NULL DEFAULT 'NEW',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TrialRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "TrialRequest_status_createdAt_idx"
ON "TrialRequest"("status", "createdAt");

CREATE INDEX "TrialRequest_email_idx"
ON "TrialRequest"("email");
