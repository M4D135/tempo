-- Abonnement calendrier ICS révocable par URL secrète.
-- Le token clair n'est jamais stocké : seul son hash SHA-256 l'est.

CREATE TYPE "CalendarSubscriptionScope" AS ENUM ('OWN', 'TEAM', 'FULL');

CREATE TABLE "CalendarSubscription" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "label" TEXT,
    "scope" "CalendarSubscriptionScope" NOT NULL DEFAULT 'OWN',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "CalendarSubscription_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CalendarSubscription_tokenHash_key" ON "CalendarSubscription"("tokenHash");
CREATE INDEX "CalendarSubscription_userId_idx" ON "CalendarSubscription"("userId");

ALTER TABLE "CalendarSubscription"
  ADD CONSTRAINT "CalendarSubscription_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE;

ALTER TABLE "CalendarSubscription"
  ADD CONSTRAINT "CalendarSubscription_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE;
