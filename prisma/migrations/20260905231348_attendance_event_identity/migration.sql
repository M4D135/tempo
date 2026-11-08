/*
  Warnings:

  - You are about to drop the column `approvedMinutes` on the `AttendanceDayApproval` table. All the data in the column will be lost.
  - Added the required column `approvedMilliseconds` to the `AttendanceDayApproval` table without a default value. This is not possible if the table is not empty.
  - Added the required column `payloadHash` to the `AttendancePunch` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "AttendanceDayApproval" DROP COLUMN "approvedMinutes",
ADD COLUMN     "approvedMilliseconds" BIGINT NOT NULL;

-- AlterTable
ALTER TABLE "AttendancePunch" ADD COLUMN     "payloadHash" TEXT NOT NULL;
