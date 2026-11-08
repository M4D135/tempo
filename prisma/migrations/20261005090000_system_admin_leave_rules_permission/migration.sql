-- Règles de congés : accorder le droit de réglage aux profils Administration système existants.
-- Ajout uniquement ; aucun rôle personnalisé touché. Idempotent.
WITH candidates AS (
  SELECT role.id, role."organizationId", role.permissions,
    (SELECT jsonb_agg(permission ORDER BY permission)
       FROM jsonb_array_elements('["leaverules.manage"]'::jsonb) AS permission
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
SELECT 'migration:20261005090000:' || id, "organizationId", 'acl_role.permissions_migrated',
       'acl_role', id, jsonb_build_object('added', added, 'migration', '20261005090000_system_admin_leave_rules_permission'),
       CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
FROM updated;
