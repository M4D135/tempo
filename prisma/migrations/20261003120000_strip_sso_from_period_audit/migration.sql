-- Constat S1 : l'action « Période CP » recopiait tout Organization.settings,
-- secret client SSO compris, dans les événements period.update. Exception
-- assumée à la règle « additif seulement » : retrait de la seule clé sso de
-- ces événements, idempotent, sans toucher aux autres événements.
UPDATE "AuditEvent"
SET "data" = "data" #- '{before,sso}' #- '{after,sso}'
WHERE "action" = 'period.update'
  AND ("data" #> '{before,sso}' IS NOT NULL OR "data" #> '{after,sso}' IS NOT NULL);
