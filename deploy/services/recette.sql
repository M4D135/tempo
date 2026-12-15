-- Lecture seule. À exécuter avec le propriétaire dans la base prévue.
-- Comparer avant/après restauration sur une infrastructure isolée.
BEGIN READ ONLY;
SELECT current_database() AS base, current_user AS controleur;
SELECT
  has_schema_privilege('tempo_@ENV@','public','USAGE') AS usage_attendu_vrai,
  has_schema_privilege('tempo_@ENV@','public','CREATE') AS creation_attendue_fausse,
  has_table_privilege('tempo_@ENV@','public._prisma_migrations','UPDATE') AS migration_attendue_fausse;
SELECT count(*) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL) AS appliquees,
       count(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL) AS inachevees
FROM _prisma_migrations;
SELECT (SELECT count(*) FROM "Organization") AS organisations,
       (SELECT count(*) FROM "User") AS comptes,
       (SELECT count(*) FROM "FirstRunSetup" WHERE "completedAt" IS NOT NULL) AS assistants_fermes;
SELECT DISTINCT ON (job) job, status, "startedAt", "errorCode" FROM "JobRun"
ORDER BY job, "startedAt" DESC;
COMMIT;
