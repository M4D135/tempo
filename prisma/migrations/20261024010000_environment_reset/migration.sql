-- Désarmé à la migration : aucun rôle créé, aucun secret, aucune demande.
CREATE TABLE public."EnvironmentResetRequest" (
  id TEXT PRIMARY KEY, "actorId" TEXT NOT NULL, "organizationId" TEXT NOT NULL,
  target JSONB NOT NULL, "planDigest" TEXT NOT NULL, "schemaDigest" TEXT NOT NULL,
  release TEXT NOT NULL, "identityEffect" TEXT NOT NULL, "authProof" JSONB NOT NULL,
  "nonceHash" TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'prepared',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'), "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedTx" TEXT, "consumedBy" TEXT, "backupReceipt" JSONB, "completedAt" TIMESTAMP(3),
  CONSTRAINT reset_status CHECK (status IN ('prepared','cancelled','database_reset_uploads_pending','completed')),
  CONSTRAINT reset_nonce CHECK ("nonceHash" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT reset_lifetime CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '15 minutes')
);
CREATE INDEX "EnvironmentResetRequest_organizationId_actorId_createdAt_idx" ON public."EnvironmentResetRequest"("organizationId", "actorId", "createdAt");

CREATE FUNCTION public.tempo_reset_operator() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,public AS $$
 SELECT current_user=session_user AND r.rolsuper AND r.oid<>d.datdba
 FROM pg_roles r CROSS JOIN pg_database d WHERE r.rolname=current_user AND d.datname=current_database()
$$;
REVOKE ALL ON FUNCTION public.tempo_reset_operator() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tempo_reset_operator() FROM CURRENT_USER;

CREATE FUNCTION public.tempo_reset_request_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Journal de reset conservé' USING ERRCODE='23514'; END IF;
 IF TG_OP='INSERT' THEN
   IF NEW.status <> 'prepared' OR NEW."consumedTx" IS NOT NULL OR NEW."consumedBy" IS NOT NULL OR NEW."backupReceipt" IS NOT NULL OR NEW."completedAt" IS NOT NULL THEN
     RAISE EXCEPTION 'Demande de reset initiale invalide' USING ERRCODE='23514';
   END IF;
   RETURN NEW;
 END IF;
 IF (to_jsonb(NEW)-ARRAY['status','consumedTx','consumedBy','backupReceipt','completedAt']) IS DISTINCT FROM
    (to_jsonb(OLD)-ARRAY['status','consumedTx','consumedBy','backupReceipt','completedAt']) THEN
   RAISE EXCEPTION 'Preuve de reset immuable' USING ERRCODE='23514';
 END IF;
 IF OLD.status='prepared' AND NEW.status='cancelled' AND
    (to_jsonb(NEW)-'status') IS NOT DISTINCT FROM (to_jsonb(OLD)-'status') THEN RETURN NEW; END IF;
 IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname=current_user AND rolsuper) OR NOT public.tempo_reset_operator() THEN
   RAISE EXCEPTION 'Opérateur maintenance distinct requis' USING ERRCODE='42501';
 END IF;
 IF (OLD.status='prepared' AND NEW.status='database_reset_uploads_pending' AND NEW."consumedTx"=txid_current()::text AND NEW."consumedBy"=current_user AND NEW."backupReceipt" IS NOT NULL)
 OR (OLD.status='database_reset_uploads_pending' AND NEW.status='completed' AND NEW."completedAt" IS NOT NULL
     AND NEW."consumedTx"=OLD."consumedTx" AND NEW."consumedBy"=OLD."consumedBy" AND NEW."backupReceipt"=OLD."backupReceipt") THEN RETURN NEW; END IF;
 RAISE EXCEPTION 'Transition reset refusée' USING ERRCODE='23514';
END $$;
CREATE TRIGGER tempo_reset_request_guard BEFORE INSERT OR UPDATE OR DELETE ON public."EnvironmentResetRequest" FOR EACH ROW EXECUTE FUNCTION public.tempo_reset_request_guard();

CREATE FUNCTION public.tempo_consume_reset(request_id text, nonce_hash text, receipt jsonb) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
DECLARE r public."EnvironmentResetRequest";
BEGIN
 IF NOT public.tempo_reset_operator() THEN RAISE EXCEPTION 'Opérateur maintenance distinct requis' USING ERRCODE='42501'; END IF;
 SELECT * INTO r FROM public."EnvironmentResetRequest" WHERE id=request_id FOR UPDATE;
 IF NOT FOUND OR r.status<>'prepared' OR r."expiresAt"<=(clock_timestamp() AT TIME ZONE 'UTC') OR r."createdAt">(clock_timestamp() AT TIME ZONE 'UTC')
 OR r."nonceHash"<>nonce_hash OR r.target->>'databaseName'<>current_database()
 OR r.target->>'databaseOid'<>(SELECT oid::text FROM pg_database WHERE datname=current_database())
 OR (SELECT count(*) FROM public."Organization")<>1
 OR NOT EXISTS(SELECT FROM public."User" WHERE id=r."actorId" AND "organizationId"=r."organizationId" AND "isSuperAdmin" AND status='ACTIVE' AND "deletedAt" IS NULL)
 OR receipt->>'requestId' IS DISTINCT FROM r.id OR receipt->>'operationId' IS DISTINCT FROM r.id
 OR receipt->>'database' IS DISTINCT FROM current_database() OR receipt->>'databaseOid' IS DISTINCT FROM r.target->>'databaseOid'
 OR receipt->>'environment' IS DISTINCT FROM r.target->>'environment'
 OR receipt->>'organizationId' IS DISTINCT FROM r."organizationId" OR receipt->>'actorId' IS DISTINCT FROM r."actorId"
 OR receipt->>'planDigest' IS DISTINCT FROM r."planDigest" OR receipt->>'schemaDigest' IS DISTINCT FROM r."schemaDigest" OR receipt->>'release' IS DISTINCT FROM r.release
 OR coalesce(receipt->>'restoreReceiptSha256','') !~ '^[a-f0-9]{64}$'
 THEN RAISE EXCEPTION 'Capacité reset refusée' USING ERRCODE='23514'; END IF;
 UPDATE public."EnvironmentResetRequest" SET status='database_reset_uploads_pending', "consumedTx"=txid_current()::text, "consumedBy"=current_user, "backupReceipt"=receipt WHERE id=request_id;
END $$;
REVOKE ALL ON FUNCTION public.tempo_consume_reset(text,text,jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tempo_consume_reset(text,text,jsonb) FROM CURRENT_USER;

CREATE OR REPLACE FUNCTION public.tempo_ledger_truncate_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 IF EXISTS(SELECT FROM pg_roles WHERE rolname=current_user AND rolsuper) THEN
   IF public.tempo_reset_operator() AND EXISTS(SELECT FROM public."EnvironmentResetRequest" WHERE status='database_reset_uploads_pending' AND "consumedTx"=txid_current()::text AND "consumedBy"=current_user) THEN RETURN NULL; END IF;
 END IF;
 RAISE EXCEPTION 'Grand livre : TRUNCATE interdit hors maintenance autorisée' USING ERRCODE='23514';
END $$;

CREATE FUNCTION public.tempo_reset_journal_truncate_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
BEGIN RAISE EXCEPTION 'Journal de reset conservé' USING ERRCODE='23514'; END $$;
CREATE TRIGGER tempo_reset_journal_truncate_guard BEFORE TRUNCATE ON public."EnvironmentResetRequest" FOR EACH STATEMENT EXECUTE FUNCTION public.tempo_reset_journal_truncate_guard();
REVOKE ALL ON FUNCTION public.tempo_reset_request_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tempo_reset_journal_truncate_guard() FROM PUBLIC;
