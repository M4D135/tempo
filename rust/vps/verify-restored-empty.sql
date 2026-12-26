BEGIN READ ONLY;
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '5s';
DO $$
DECLARE
    candidate record;
    populated boolean;
BEGIN
    FOR candidate IN
        SELECT tablename FROM pg_tables
        WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations'
    LOOP
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I LIMIT 1)', current_schema(), candidate.tablename)
            INTO populated;
        IF populated THEN
            RAISE EXCEPTION 'Instantané initial refusé : des données métier existent déjà.';
        END IF;
    END LOOP;
END;
$$;
COMMIT;
