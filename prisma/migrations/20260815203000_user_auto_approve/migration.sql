-- Mode de gestion par personne : « confiance » = pré-validation automatique
-- de ses demandes (le manager est alerté, sans action requise).
ALTER TABLE "User" ADD COLUMN "autoApprove" BOOLEAN NOT NULL DEFAULT false;
