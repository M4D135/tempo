SELECT jsonb_build_object(
    'permissions',(SELECT jsonb_agg(to_jsonb(x) ORDER BY kind,name) FROM (
      SELECT kind,name,pg_get_userbyid(owner_oid) AS owner,(SELECT jsonb_agg(jsonb_build_object('grantor',pg_get_userbyid(a.grantor),'grantee',CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END,'privilege',a.privilege_type,'grantable',a.is_grantable) ORDER BY a.grantor,a.grantee,a.privilege_type,a.is_grantable) FROM aclexplode(coalesce(objects.acl,acldefault(objects.object_type,objects.owner_oid))) a) AS grants FROM (
        SELECT 'relation' AS kind,c.relname AS name,c.relowner AS owner_oid,c.relacl AS acl,CASE WHEN c.relkind='S' THEN 'S'::"char" ELSE 'r'::"char" END AS object_type FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','S','v','m','p')
        UNION ALL SELECT 'function',p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',p.proowner,p.proacl,'f'::"char" FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
        UNION ALL SELECT 'schema',nspname,nspowner,nspacl,'n'::"char" FROM pg_namespace WHERE nspname='public'
        UNION ALL SELECT 'database','target',datdba,datacl,'d'::"char" FROM pg_database WHERE datname=current_database()
      ) objects
    ) x),
    'database',(SELECT jsonb_build_object('encoding',encoding,'collate',datcollate,'ctype',datctype,'provider',datlocprovider,'locale',coalesce(to_jsonb(d)->'datlocale',to_jsonb(d)->'daticulocale'),'icuRules',to_jsonb(d)->'daticurules') FROM pg_database d WHERE datname=current_database()),
    'enums',(SELECT jsonb_agg(to_jsonb(x) ORDER BY name,position) FROM (SELECT t.typname AS name,e.enumsortorder AS position,e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public') x),
    'rowSecurity',(SELECT jsonb_agg(to_jsonb(x) ORDER BY name) FROM (SELECT c.relname AS name,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r') x),
    'policies',(SELECT jsonb_agg(to_jsonb(x) ORDER BY tablename,policyname) FROM (SELECT tablename,policyname,permissive,roles,cmd,qual,with_check FROM pg_policies WHERE schemaname='public') x),
    'columns',(SELECT jsonb_agg(to_jsonb(x) ORDER BY table_name,ordinal_position) FROM
      (SELECT table_name,column_name,row_number() OVER(PARTITION BY table_name ORDER BY ordinal_position) AS ordinal_position,column_default,is_nullable,data_type,udt_name,character_maximum_length,numeric_precision,numeric_scale FROM information_schema.columns WHERE table_schema='public') x),
    'constraints',(SELECT jsonb_agg(to_jsonb(x) ORDER BY relation,name) FROM
      (SELECT c.relname AS relation,n.conname AS name,pg_get_constraintdef(n.oid) AS definition FROM pg_constraint n JOIN pg_class c ON c.oid=n.conrelid JOIN pg_namespace s ON s.oid=c.relnamespace WHERE s.nspname='public') x),
    'indexes',(SELECT jsonb_agg(to_jsonb(x) ORDER BY indexname) FROM
      (SELECT indexname,indexdef FROM pg_indexes WHERE schemaname='public') x),
    'functions',(SELECT jsonb_agg(to_jsonb(x) ORDER BY name,definition) FROM
      (SELECT p.proname AS name,pg_get_functiondef(p.oid) AS definition FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.prokind IN ('f','p')) x),
    'triggers',(SELECT jsonb_agg(to_jsonb(x) ORDER BY relation,name) FROM
      (SELECT c.relname AS relation,t.tgname AS name,pg_get_triggerdef(t.oid) AS definition,t.tgenabled AS enabled FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal) x)
  )::text AS schema
