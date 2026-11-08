-- Défense en profondeur du grand livre. Les rôles propriétaires conservent
-- leurs droits DDL : ces gardes préviennent les mutations applicatives erronées.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '300s';

CREATE FUNCTION public.tempo_valid_civil_date(value text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public AS $$
DECLARE y integer; m integer; d integer;
BEGIN
  IF value IS NULL OR length(value) <> 10 OR value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN RETURN false; END IF;
  y := substring(value, 1, 4)::integer;
  m := substring(value, 6, 2)::integer;
  d := substring(value, 9, 2)::integer;
  IF y < 1 OR m NOT BETWEEN 1 AND 12 OR d NOT BETWEEN 1 AND 31 THEN RETURN false; END IF;
  RETURN d <= extract(day FROM make_date(y, m, 1) + interval '1 month - 1 day');
END;
$$;

CREATE FUNCTION public.tempo_half_day(value numeric) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public AS $$
  SELECT value IS NOT NULL AND value::text NOT IN ('NaN', 'Infinity', '-Infinity') AND mod(value, 0.5) = 0;
$$;

CREATE FUNCTION public.tempo_ledger_quantity(kind text, value numeric) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public AS $$
  SELECT public.tempo_half_day(value) AND CASE
    WHEN kind IN ('ALLOCATION','ACCRUAL','CARRYOVER','MIGRATION','RESTITUTION','RESERVATION_RELEASE') THEN value > 0
    WHEN kind IN ('RESERVATION','CONSUMPTION','EXPIRATION','CARRYOVER_OUT') THEN value < 0
    WHEN kind = 'ADJUSTMENT' THEN value <> 0
    ELSE false END;
$$;

-- Les colonnes qui déterminent un tenant ou l'identité d'un compte ne sont
-- jamais réaffectées. Cela ferme aussi la course parent/enfant : aucun parent
-- ne peut changer de tenant pendant ou après l'insertion de sa référence.
CREATE FUNCTION public.tempo_fixed_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE field text;
BEGIN
  FOREACH field IN ARRAY TG_ARGV LOOP
    IF to_jsonb(OLD)->field IS DISTINCT FROM to_jsonb(NEW)->field THEN
      RAISE EXCEPTION 'Identité comptable ou organisation immuable (%)', field USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
CREATE TRIGGER tempo_user_tenant_fixed BEFORE UPDATE OF "organizationId" ON public."User"
FOR EACH ROW EXECUTE FUNCTION public.tempo_fixed_identity('organizationId');
CREATE TRIGGER tempo_type_tenant_fixed BEFORE UPDATE OF "organizationId" ON public."LeaveType"
FOR EACH ROW EXECUTE FUNCTION public.tempo_fixed_identity('organizationId');
CREATE TRIGGER tempo_policy_type_fixed BEFORE UPDATE OF "leaveTypeId" ON public."LeavePolicy"
FOR EACH ROW EXECUTE FUNCTION public.tempo_fixed_identity('leaveTypeId');
CREATE TRIGGER tempo_request_tenant_fixed BEFORE UPDATE OF "organizationId" ON public."LeaveRequest"
FOR EACH ROW EXECUTE FUNCTION public.tempo_fixed_identity('organizationId');
CREATE TRIGGER tempo_adjustment_tenant_fixed BEFORE UPDATE OF "organizationId" ON public."BalanceAdjustmentRequest"
FOR EACH ROW EXECUTE FUNCTION public.tempo_fixed_identity('organizationId');
CREATE TRIGGER tempo_account_identity_fixed BEFORE UPDATE OF "userId", "leaveTypeId", "periodStart", "periodEnd" ON public."LeaveBalanceAccount"
FOR EACH ROW EXECUTE FUNCTION public.tempo_fixed_identity('userId','leaveTypeId','periodStart','periodEnd');

CREATE FUNCTION public.tempo_request_tenant() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM public."User" WHERE id = NEW."userId" AND "organizationId" = NEW."organizationId")
    OR NOT EXISTS (SELECT FROM public."LeaveType" WHERE id = NEW."leaveTypeId" AND "organizationId" = NEW."organizationId")
    OR (NEW."backupUserId" IS NOT NULL AND NOT EXISTS (SELECT FROM public."User" WHERE id = NEW."backupUserId" AND "organizationId" = NEW."organizationId"))
    OR (NEW."policyId" IS NOT NULL AND NOT EXISTS (SELECT FROM public."LeavePolicy" p JOIN public."LeaveType" t ON t.id = p."leaveTypeId" WHERE p.id = NEW."policyId" AND t."organizationId" = NEW."organizationId")) THEN
    RAISE EXCEPTION 'Demande : référence extérieure à l’organisation' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER tempo_request_tenant BEFORE INSERT OR UPDATE ON public."LeaveRequest"
FOR EACH ROW EXECUTE FUNCTION public.tempo_request_tenant();

CREATE FUNCTION public.tempo_account_tenant() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM public."User" u JOIN public."LeaveType" t ON t."organizationId" = u."organizationId" WHERE u.id = NEW."userId" AND t.id = NEW."leaveTypeId") THEN
    RAISE EXCEPTION 'Compte : référence extérieure à l’organisation' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER tempo_account_tenant BEFORE INSERT OR UPDATE ON public."LeaveBalanceAccount"
FOR EACH ROW EXECUTE FUNCTION public.tempo_account_tenant();

CREATE FUNCTION public.tempo_adjustment_tenant() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM public."LeaveType" WHERE id = NEW."leaveTypeId" AND "organizationId" = NEW."organizationId")
    OR NOT EXISTS (SELECT FROM public."User" WHERE id = NEW."requesterId" AND "organizationId" = NEW."organizationId")
    OR NOT EXISTS (SELECT FROM public."User" WHERE id = NEW."approverUserId" AND "organizationId" = NEW."organizationId")
    OR (NEW."decidedById" IS NOT NULL AND NOT EXISTS (SELECT FROM public."User" WHERE id = NEW."decidedById" AND "organizationId" = NEW."organizationId"))
    OR (NEW."delegatedFromUserId" IS NOT NULL AND EXISTS (SELECT FROM public."User" WHERE id = NEW."delegatedFromUserId" AND "organizationId" <> NEW."organizationId")) THEN
    RAISE EXCEPTION 'Ajustement : référence extérieure à l’organisation' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER tempo_adjustment_tenant BEFORE INSERT OR UPDATE ON public."BalanceAdjustmentRequest"
FOR EACH ROW EXECUTE FUNCTION public.tempo_adjustment_tenant();

CREATE FUNCTION public.tempo_ledger_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE tenant text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF public.tempo_local_maintenance('test_cleanup') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Grand livre immuable : suppression interdite' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- La copie DEV est anonymisée avant son renommage. Seul le masque constant
    -- du motif est permis ; ni quantité, ni identité, ni date, ni référence.
    IF public.tempo_local_maintenance('dev_anonymize')
      AND NEW.reason = 'Texte anonymisé' AND OLD.reason IS NOT NULL
      AND (to_jsonb(NEW) - 'reason') IS NOT DISTINCT FROM (to_jsonb(OLD) - 'reason') THEN RETURN NEW; END IF;
    IF (to_jsonb(NEW) - ARRAY['requestId','adjustmentRequestId']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['requestId','adjustmentRequestId']) THEN
      RAISE EXCEPTION 'Grand livre immuable : modification interdite' USING ERRCODE = '23514';
    END IF;
    IF NEW."requestId" IS DISTINCT FROM OLD."requestId" THEN
      IF NEW."requestId" IS NOT NULL OR pg_trigger_depth() < 2 OR EXISTS (SELECT FROM public."LeaveRequest" WHERE id = OLD."requestId") THEN
        RAISE EXCEPTION 'Grand livre : déliaison de demande injustifiée' USING ERRCODE = '23514';
      END IF;
    END IF;
    IF NEW."adjustmentRequestId" IS DISTINCT FROM OLD."adjustmentRequestId" THEN
      IF NEW."adjustmentRequestId" IS NOT NULL OR pg_trigger_depth() < 2 OR EXISTS (SELECT FROM public."BalanceAdjustmentRequest" WHERE id = OLD."adjustmentRequestId") THEN
        RAISE EXCEPTION 'Grand livre : déliaison d’ajustement injustifiée' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  SELECT u."organizationId" INTO tenant FROM public."LeaveBalanceAccount" a JOIN public."User" u ON u.id = a."userId" WHERE a.id = NEW."accountId";
  IF tenant IS NULL
    OR (NEW."requestId" IS NOT NULL AND NOT EXISTS (SELECT FROM public."LeaveRequest" WHERE id = NEW."requestId" AND "organizationId" = tenant))
    OR (NEW."adjustmentRequestId" IS NOT NULL AND NOT EXISTS (SELECT FROM public."BalanceAdjustmentRequest" WHERE id = NEW."adjustmentRequestId" AND "organizationId" = tenant))
    OR (NEW."createdById" IS NOT NULL AND NOT EXISTS (SELECT FROM public."User" WHERE id = NEW."createdById" AND "organizationId" = tenant)) THEN
    RAISE EXCEPTION 'Grand livre : référence extérieure à l’organisation' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE FUNCTION public.tempo_local_maintenance(purpose text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT coalesce(CASE purpose
    WHEN 'test_cleanup' THEN current_database() ~ '_test$' AND current_setting('tempo.test_cleanup', true) = '1'
    WHEN 'dev_anonymize' THEN current_database() ~ '_test$' AND current_setting('tempo.dev_anonymize', true) = '1'
    WHEN 'dev_purge' THEN (current_database() IN ('tempo','tempo_dev','tempo_staging') OR current_database() ~ '_test$') AND current_setting('tempo.dev_purge', true) = '1'
    ELSE false END, false);
$$;

CREATE TRIGGER tempo_ledger_guard BEFORE INSERT OR UPDATE OR DELETE ON public."LeaveBalanceTransaction"
FOR EACH ROW EXECUTE FUNCTION public.tempo_ledger_guard();

CREATE FUNCTION public.tempo_ledger_truncate_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF public.tempo_local_maintenance('dev_purge') THEN RETURN NULL; END IF;
  RAISE EXCEPTION 'Grand livre : TRUNCATE interdit hors purge de développement' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER tempo_ledger_truncate_guard BEFORE TRUNCATE ON public."LeaveBalanceTransaction"
FOR EACH STATEMENT EXECUTE FUNCTION public.tempo_ledger_truncate_guard();

ALTER TABLE public."LeaveRequest" ADD CONSTRAINT "LeaveRequest_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES public."Organization"(id) ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
ALTER TABLE public."LeaveRequest" ADD CONSTRAINT "LeaveRequest_dates_valid"
CHECK (public.tempo_valid_civil_date("startDate") AND public.tempo_valid_civil_date("endDate") AND "startDate" <= "endDate") NOT VALID;
ALTER TABLE public."LeaveRequest" ADD CONSTRAINT "LeaveRequest_quantity_valid"
CHECK (public.tempo_half_day("chargedQuantity") AND "chargedQuantity" >= 0) NOT VALID;
ALTER TABLE public."LeaveBalanceAccount" ADD CONSTRAINT "LeaveBalanceAccount_dates_valid"
CHECK (public.tempo_valid_civil_date("periodStart") AND public.tempo_valid_civil_date("periodEnd") AND "periodStart" <= "periodEnd") NOT VALID;
ALTER TABLE public."LeaveBalanceTransaction" ADD CONSTRAINT "LeaveBalanceTransaction_quantity_valid"
CHECK (public.tempo_ledger_quantity(type::text, quantity)) NOT VALID;
ALTER TABLE public."LeaveBalanceTransaction" ADD CONSTRAINT "LeaveBalanceTransaction_date_valid"
CHECK (public.tempo_valid_civil_date("effectiveDate")) NOT VALID;

ALTER TABLE public."LeaveRequest" VALIDATE CONSTRAINT "LeaveRequest_organizationId_fkey";
ALTER TABLE public."LeaveRequest" VALIDATE CONSTRAINT "LeaveRequest_dates_valid";
ALTER TABLE public."LeaveRequest" VALIDATE CONSTRAINT "LeaveRequest_quantity_valid";
ALTER TABLE public."LeaveBalanceAccount" VALIDATE CONSTRAINT "LeaveBalanceAccount_dates_valid";
ALTER TABLE public."LeaveBalanceTransaction" VALIDATE CONSTRAINT "LeaveBalanceTransaction_quantity_valid";
ALTER TABLE public."LeaveBalanceTransaction" VALIDATE CONSTRAINT "LeaveBalanceTransaction_date_valid";

-- Les triggers ne valident pas rétroactivement les lignes existantes. Refuser
-- la migration entière si une relation historique traverse une organisation.
DO $$ BEGIN
  IF EXISTS (
    SELECT FROM public."LeaveRequest" r
    WHERE NOT EXISTS (SELECT FROM public."User" u WHERE u.id = r."userId" AND u."organizationId" = r."organizationId")
      OR NOT EXISTS (SELECT FROM public."LeaveType" t WHERE t.id = r."leaveTypeId" AND t."organizationId" = r."organizationId")
      OR (r."backupUserId" IS NOT NULL AND NOT EXISTS (SELECT FROM public."User" u WHERE u.id = r."backupUserId" AND u."organizationId" = r."organizationId"))
      OR (r."policyId" IS NOT NULL AND NOT EXISTS (SELECT FROM public."LeavePolicy" p JOIN public."LeaveType" t ON t.id = p."leaveTypeId" WHERE p.id = r."policyId" AND t."organizationId" = r."organizationId"))
  ) OR EXISTS (
    SELECT FROM public."LeaveBalanceAccount" a JOIN public."User" u ON u.id = a."userId" JOIN public."LeaveType" t ON t.id = a."leaveTypeId" WHERE u."organizationId" <> t."organizationId"
  ) OR EXISTS (
    SELECT FROM public."BalanceAdjustmentRequest" a
    WHERE NOT EXISTS (SELECT FROM public."User" u WHERE u.id = a."requesterId" AND u."organizationId" = a."organizationId")
      OR NOT EXISTS (SELECT FROM public."User" u WHERE u.id = a."approverUserId" AND u."organizationId" = a."organizationId")
      OR NOT EXISTS (SELECT FROM public."LeaveType" t WHERE t.id = a."leaveTypeId" AND t."organizationId" = a."organizationId")
      OR (a."decidedById" IS NOT NULL AND NOT EXISTS (SELECT FROM public."User" u WHERE u.id = a."decidedById" AND u."organizationId" = a."organizationId"))
      OR (a."delegatedFromUserId" IS NOT NULL AND EXISTS (SELECT FROM public."User" u WHERE u.id = a."delegatedFromUserId" AND u."organizationId" <> a."organizationId"))
  ) OR EXISTS (
    SELECT FROM public."LeaveBalanceTransaction" l JOIN public."LeaveBalanceAccount" a ON a.id = l."accountId" JOIN public."User" u ON u.id = a."userId"
    WHERE (l."requestId" IS NOT NULL AND NOT EXISTS (SELECT FROM public."LeaveRequest" r WHERE r.id = l."requestId" AND r."organizationId" = u."organizationId"))
      OR (l."adjustmentRequestId" IS NOT NULL AND NOT EXISTS (SELECT FROM public."BalanceAdjustmentRequest" r WHERE r.id = l."adjustmentRequestId" AND r."organizationId" = u."organizationId"))
      OR (l."createdById" IS NOT NULL AND EXISTS (SELECT FROM public."User" c WHERE c.id = l."createdById" AND c."organizationId" <> u."organizationId"))
  ) THEN RAISE EXCEPTION 'Précontrôle T4 : relations historiques hors organisation, migration annulée'; END IF;
END $$;
COMMIT;
