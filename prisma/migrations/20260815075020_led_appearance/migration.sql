-- CreateEnum
CREATE TYPE "DailyMessageFontFamily" AS ENUM ('SYSTEM', 'SERIF', 'MONO', 'ROUNDED');

-- CreateEnum
CREATE TYPE "DailyMessageBannerHeight" AS ENUM ('COMPACT', 'NORMAL', 'LARGE');

-- AlterTable
ALTER TABLE "DailyMessageConfig" ADD COLUMN     "appearanceBgColor" TEXT,
ADD COLUMN     "appearanceFontFamily" "DailyMessageFontFamily" NOT NULL DEFAULT 'SYSTEM',
ADD COLUMN     "appearanceFontScale" INTEGER NOT NULL DEFAULT 100,
ADD COLUMN     "appearanceHeight" "DailyMessageBannerHeight" NOT NULL DEFAULT 'NORMAL',
ADD COLUMN     "appearanceTextColor" TEXT;
