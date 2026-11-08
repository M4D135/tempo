-- Constat G9 : un responsable peut retirer une version publiée du cahier de
-- relève. Migration additive : deux colonnes facultatives, aucune donnée modifiée.
ALTER TABLE "ShiftHandoverRevision" ADD COLUMN "withdrawnAt" TIMESTAMP(3);
ALTER TABLE "ShiftHandoverRevision" ADD COLUMN "withdrawnById" TEXT;
