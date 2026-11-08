-- Seuils de continuité absolus ou proportionnels, calculés par demi-journée.
CREATE TYPE "CoverageThresholdType" AS ENUM ('ABSOLUTE', 'PERCENT');
CREATE TYPE "TeamRuleEditorRole" AS ENUM ('OWNER', 'DEPUTY');

ALTER TABLE "Team"
ADD COLUMN "coverageThresholdType" "CoverageThresholdType" NOT NULL DEFAULT 'ABSOLUTE',
ADD COLUMN "minimumAvailablePercent" INTEGER NOT NULL DEFAULT 0;

-- Responsables opérationnels autorisés à régler une activité sans leur donner
-- les droits d'administration structurelle du tenant.
CREATE TABLE "TeamRuleEditor" (
    "id" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "TeamRuleEditorRole" NOT NULL DEFAULT 'DEPUTY',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TeamRuleEditor_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TeamRuleEditor_teamId_userId_key"
ON "TeamRuleEditor"("teamId", "userId");

CREATE INDEX "TeamRuleEditor_userId_idx"
ON "TeamRuleEditor"("userId");

ALTER TABLE "TeamRuleEditor"
ADD CONSTRAINT "TeamRuleEditor_teamId_fkey"
FOREIGN KEY ("teamId") REFERENCES "Team"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TeamRuleEditor"
ADD CONSTRAINT "TeamRuleEditor_userId_fkey"
FOREIGN KEY ("userId") REFERENCES "User"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

-- Seul le profil système Manager reçoit ces capacités opérationnelles.
-- Administration reste un rôle de configuration, cumulable explicitement.
UPDATE "AclRole"
SET
  "permissions" = (
    SELECT COALESCE(JSONB_AGG(DISTINCT permission), '[]'::jsonb)
    FROM JSONB_ARRAY_ELEMENTS(
      "AclRole"."permissions"
      || '["coverage.rule.manage.assigned", "request.record.team"]'::jsonb
    ) AS permission
  ),
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "isSystem" = TRUE
  AND "sortOrder" = 100;
