-- La surface d'import ayant été retirée, aucune permission orpheline ne doit
-- subsister, y compris dans les rôles personnalisés.
UPDATE "AclRole"
SET
  "permissions" = "permissions" - 'import.run',
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "permissions" @> '["import.run"]'::jsonb;

-- Le profil Administration reste global, sans hériter implicitement des
-- capacités opérationnelles du profil Manager. Cette correction est one-shot :
-- les déploiements suivants ne réécrivent plus les rôles personnalisés.
UPDATE "AclRole"
SET
  "permissions" = "permissions"
    - 'request.approve.team'
    - 'projection.view.team',
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "isSystem" = TRUE
  AND "sortOrder" = 0;

-- Les deux capacités qui définissent la responsabilité Manager ne peuvent pas
-- disparaître du profil système.
UPDATE "AclRole"
SET
  "permissions" = (
    SELECT COALESCE(JSONB_AGG(DISTINCT permission), '[]'::jsonb)
    FROM JSONB_ARRAY_ELEMENTS(
      "AclRole"."permissions"
      || '["request.approve.team", "projection.view.team"]'::jsonb
    ) AS permission
  ),
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "isSystem" = TRUE
  AND "sortOrder" = 100;

-- Matérialise le profil legacy uniquement pour les comptes qui n'ont encore
-- aucune assignation ACL. Les comptes déjà configurés conservent exactement
-- leurs rôles explicites et ne reçoivent donc aucun privilège supplémentaire.
INSERT INTO "UserAclRole" ("id", "userId", "roleId", "createdAt")
SELECT
  CONCAT('acl_backfill_', MD5(u.id || ':' || r.id)),
  u.id,
  r.id,
  CURRENT_TIMESTAMP
FROM "User" u
JOIN "AclRole" r
  ON r."organizationId" = u."organizationId"
  AND r."isSystem" = TRUE
  AND r."sortOrder" = CASE u.role::text
    WHEN 'ADMIN' THEN 0
    WHEN 'MANAGER' THEN 100
    WHEN 'EMPLOYEE' THEN 200
    WHEN 'AUDITOR' THEN 300
  END
WHERE NOT EXISTS (
  SELECT 1
  FROM "UserAclRole" existing
  JOIN "AclRole" existing_role ON existing_role.id = existing."roleId"
  WHERE existing."userId" = u.id
    AND existing_role."organizationId" = u."organizationId"
)
ON CONFLICT ("userId", "roleId") DO NOTHING;

-- Les responsabilités opérationnelles déjà matérialisées dans l'organigramme
-- reçoivent explicitement le profil Manager. Un administrateur responsable
-- cumule donc Administration + Manager au lieu de confondre les deux.
INSERT INTO "UserAclRole" ("id", "userId", "roleId", "createdAt")
SELECT
  CONCAT('acl_manager_', MD5(u.id || ':' || manager_role.id)),
  u.id,
  manager_role.id,
  CURRENT_TIMESTAMP
FROM "User" u
JOIN "AclRole" manager_role
  ON manager_role."organizationId" = u."organizationId"
  AND manager_role."isSystem" = TRUE
  AND manager_role."sortOrder" = 100
WHERE EXISTS (
  SELECT 1
  FROM "Team" team
  WHERE team."organizationId" = u."organizationId"
    AND team."managerId" = u.id
)
OR EXISTS (
  SELECT 1
  FROM "User" report
  WHERE report."organizationId" = u."organizationId"
    AND report."managerId" = u.id
)
ON CONFLICT ("userId", "roleId") DO NOTHING;
