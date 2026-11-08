-- Le titre du panneau est facultatif. Les valeurs existantes sont conservées :
-- désactiver le titre d'une équipe ne touche ni au catalogue ni à ses filtres.
ALTER TABLE "DailyMessageConfig"
  ALTER COLUMN "label" DROP NOT NULL,
  ALTER COLUMN "label" DROP DEFAULT;

ALTER TABLE "DailyMessageConfig"
  DROP CONSTRAINT IF EXISTS "DailyMessageConfig_label_check";

ALTER TABLE "DailyMessageConfig"
  ADD CONSTRAINT "DailyMessageConfig_label_check"
  CHECK (
    "label" IS NULL
    OR CHAR_LENGTH(BTRIM("label")) BETWEEN 1 AND 80
  );
