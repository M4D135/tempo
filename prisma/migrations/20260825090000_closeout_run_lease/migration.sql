-- Lease de clôture : permet de reprendre un run PENDING abandonné tout en
-- empêchant l'ancien worker d'écrire ou de finaliser après la reprise.
ALTER TABLE "CloseoutRun"
  ADD COLUMN "leaseToken" TEXT,
  ADD COLUMN "heartbeatAt" TIMESTAMP(3);

-- Les runs historiques en cours deviennent récupérables à partir de leur
-- date de démarrage ; les runs terminés n'ont pas de lease actif.
UPDATE "CloseoutRun"
SET "heartbeatAt" = "startedAt"
WHERE "status" = 'PENDING' AND "heartbeatAt" IS NULL;
