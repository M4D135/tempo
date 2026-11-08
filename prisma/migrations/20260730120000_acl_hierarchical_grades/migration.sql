-- Les responsabilités applicatives (Administration, Audit, rôles métier
-- transverses) se cumulent. Les grades hiérarchiques sont exclusifs par
-- niveau : seul le niveau maximal assigné à une personne s'applique.
CREATE TYPE "AclRoleKind" AS ENUM ('GRADE', 'APP');

ALTER TABLE "AclRole"
ADD COLUMN "kind" "AclRoleKind" NOT NULL DEFAULT 'APP',
ADD COLUMN "level" INTEGER NOT NULL DEFAULT 0;

-- Tous les rôles historiques restent APP par défaut : aucune permission
-- personnalisée ne disparaît au déploiement. Seuls les deux profils système
-- explicitement hiérarchiques sont reclassés.
UPDATE "AclRole"
SET
  "kind" = 'GRADE',
  "level" = CASE "sortOrder"
    WHEN 100 THEN 50 -- Manager
    WHEN 200 THEN 10 -- Employé
  END,
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "isSystem" = TRUE
  AND "sortOrder" IN (100, 200);

ALTER TABLE "AclRole"
ADD CONSTRAINT "AclRole_level_non_negative_check"
CHECK ("level" >= 0);

CREATE INDEX "AclRole_organizationId_kind_level_idx"
ON "AclRole"("organizationId", "kind", "level");
