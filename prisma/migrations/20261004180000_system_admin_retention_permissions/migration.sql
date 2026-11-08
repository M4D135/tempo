-- T6 : aligner les profils Administration historiques sur les droits déjà
-- présents dans le seed. Ajout uniquement ; aucun rôle personnalisé touché.
-- Les Managers possèdent déjà team.assign.self en production.
WITH candidates AS (
  SELECT role.id, role."organizationId", role.permissions,
    (SELECT jsonb_agg(permission ORDER BY permission)
       FROM jsonb_array_elements('["retention.manage", "team.assign.self"]'::jsonb) AS permission
      WHERE NOT role.permissions @> jsonb_build_array(permission)) AS added
  FROM "AclRole" role
  WHERE role."isSystem" = TRUE AND role."sortOrder" = 0
    AND role.kind = 'APP' AND jsonb_typeof(role.permissions) = 'array'
), updated AS (
  UPDATE "AclRole" role
     SET permissions = role.permissions || candidates.added,
         "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
    FROM candidates
   WHERE role.id = candidates.id AND candidates.added IS NOT NULL
  RETURNING role.id, role."organizationId", candidates.added
)
INSERT INTO "AuditEvent" (id, "organizationId", action, "subjectType", "subjectId", data, "createdAt")
SELECT 'migration:20261004180000:' || id, "organizationId", 'acl_role.permissions_migrated',
       'acl_role', id, jsonb_build_object('added', added, 'migration', '20261004180000_system_admin_retention_permissions'),
       CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
FROM updated;
