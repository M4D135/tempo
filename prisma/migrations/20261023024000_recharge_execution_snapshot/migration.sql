-- Instantané d'écriture d'un run de recharge : le type de congé, le motif et
-- l'année de compte réellement consommés sont figés avec le périmètre.
-- Une édition ultérieure du programme (type, motif, quantité) ne réécrit donc
-- jamais l'historique ni un réessai/rattrapage déjà engagé.
--
-- Colonnes nullables : les runs antérieurs retombent sur les valeurs du
-- programme, sans réécriture ni blocage de migration.

ALTER TABLE "RechargeRun"
  ADD COLUMN "leaveTypeId" TEXT,
  ADD COLUMN "reason" TEXT,
  ADD COLUMN "accountYear" INTEGER;
