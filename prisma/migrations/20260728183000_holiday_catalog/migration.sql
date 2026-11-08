-- Catalogue de jours fériés explicite par zone et traçabilité de la source.
ALTER TABLE "HolidayCalendar"
ADD COLUMN "zone" TEXT NOT NULL DEFAULT 'metropole';

CREATE TYPE "HolidaySource" AS ENUM ('MANUAL', 'OFFICIAL_FR', 'IMPORT');

ALTER TABLE "Holiday"
ADD COLUMN "source" "HolidaySource" NOT NULL DEFAULT 'MANUAL';
