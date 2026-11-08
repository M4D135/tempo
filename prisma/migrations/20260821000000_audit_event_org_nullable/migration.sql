-- P0-5: organizationId nullable sur AuditEvent
-- Les événements de sécurité (échecs de login) sont GLOBAUX (organizationId null),
-- visibles par l'opérateur et non rattachés à un tenant.
ALTER TABLE "AuditEvent" ALTER COLUMN "organizationId" DROP NOT NULL;
