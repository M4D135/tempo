-- Sites & agences : adresse complète et coordonnées (carte), unicité du nom.
ALTER TABLE "Site" ADD COLUMN     "address" TEXT,
ADD COLUMN     "postalCode" TEXT,
ADD COLUMN     "city" TEXT,
ADD COLUMN     "latitude" DOUBLE PRECISION,
ADD COLUMN     "longitude" DOUBLE PRECISION;

-- CreateIndex
CREATE UNIQUE INDEX "Site_organizationId_name_key" ON "Site"("organizationId", "name");
