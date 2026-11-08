-- Date de naissance privée, stockée comme date civile ISO (YYYY-MM-DD).
-- Les vues d'équipe n'exposent que l'occurrence annuelle (mois/jour).
ALTER TABLE "User" ADD COLUMN "birthDate" TEXT;
ALTER TABLE "User" ADD COLUMN "birthdayVisible" BOOLEAN NOT NULL DEFAULT false;
