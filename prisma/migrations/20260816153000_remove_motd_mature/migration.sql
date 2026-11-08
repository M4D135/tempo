-- Suppression du registre mature des messages du jour.
ALTER TABLE "DailyMessage" DROP COLUMN IF EXISTS "mature";
ALTER TABLE "DailyMessageConfig" DROP COLUMN IF EXISTS "allowMature";
