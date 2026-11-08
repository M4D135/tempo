-- Garde-fous d'activation et de rattrapage des programmes de recharge.
-- Additif : colonnes nullables ou dotées d'un défaut, aucune donnée réécrite.
--
-- activationEffectiveDate : date civile du fuseau de l'organisation à partir de
-- laquelle les occurrences sont créditées. Une activation ou une reprise ne
-- rattrape jamais implicitement le passé ; un rattrapage explicite reste borné
-- aux runs FAILED/PARTIAL déjà exécutés.
-- activatedById : trace de l'acteur de la dernière activation.
-- reason : motif lisible, repris dans le grand livre des crédits.
-- RechargeRun.updatedAt : date de la dernière tentative, y compris DEFERRED.

ALTER TABLE "RechargeProgram"
  ADD COLUMN "reason" TEXT,
  ADD COLUMN "activationEffectiveDate" TEXT,
  ADD COLUMN "activatedAt" TIMESTAMP(3),
  ADD COLUMN "activatedById" TEXT;

ALTER TABLE "RechargeRun"
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
