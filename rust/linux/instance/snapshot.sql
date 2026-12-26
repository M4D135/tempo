BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT format(
  'SELECT %L; COPY (SELECT row_to_json(t)::text FROM public.%I t ORDER BY row_to_json(t)::text COLLATE "C") TO STDOUT; SELECT %L;',
  '@tempo-backup-v1:table:' || tablename, tablename, '@tempo-backup-v1:end:' || tablename
) FROM pg_catalog.pg_tables WHERE schemaname='public' ORDER BY tablename COLLATE "C"
\gexec
SELECT '@tempo-backup-v1:migrations';
SELECT migration_name, checksum, finished_at IS NOT NULL, rolled_back_at IS NOT NULL, applied_steps_count FROM public."_prisma_migrations" ORDER BY migration_name COLLATE "C",id;
COMMIT;
\echo @tempo-backup-v1:complete
