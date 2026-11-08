-- Snapshot d'exécution des programmes de recharge : gèle à la première exécution
-- la liste des bénéficiaires crédibles, ceux ignorés, et la quantité en vigueur,
-- afin qu'un réessai ne re-résolve pas le périmètre (pas d'extension implicite
-- d'un lot historique à des entrants arrivés après l'occurrence).
ALTER TABLE "RechargeRun"
  ADD COLUMN "beneficiaryIds" JSONB,
  ADD COLUMN "skippedIds" JSONB,
  ADD COLUMN "quantity" DECIMAL(6,2) NOT NULL DEFAULT 0;
