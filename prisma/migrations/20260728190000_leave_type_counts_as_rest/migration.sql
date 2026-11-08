-- Classification explicite des types qui alimentent l'assistant de pauses.
-- Valeur sûre par défaut : aucun nouveau type n'est inclus sans choix explicite.
ALTER TABLE "LeaveType"
ADD COLUMN "countsAsRest" BOOLEAN NOT NULL DEFAULT false;

-- Migration des types de repos usuels déjà présents, uniquement s'ils sont publics.
-- Maladie, formation, événements familiaux et catégories masquées restent exclus.
UPDATE "LeaveType"
SET "countsAsRest" = true
WHERE "privacyLevel" = 'PUBLIC'
  AND UPPER("code") IN ('CP', 'RTT', 'RECUP');
