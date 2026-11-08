-- AlterTable
-- Durées additives : aucune ligne existante n'est réécrite, aucune purge
-- n'est déclenchée par la migration elle-même.
ALTER TABLE "RetentionPolicy" ADD COLUMN     "operationsDays" INTEGER NOT NULL DEFAULT 1825,
ADD COLUMN     "accountRequestsDays" INTEGER NOT NULL DEFAULT 365;

-- CreateIndex
CREATE INDEX "AttendancePunch_organizationId_teamId_workDate_idx" ON "AttendancePunch"("organizationId", "teamId", "workDate");

-- CreateIndex
CREATE INDEX "AttendanceCorrection_organizationId_userId_status_workDate_idx" ON "AttendanceCorrection"("organizationId", "userId", "status", "workDate");
