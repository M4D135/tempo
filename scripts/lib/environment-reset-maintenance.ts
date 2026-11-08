// Exécuteur opérateur uniquement. Ce module ne démarre rien à l'import.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, statfs } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

export class ResetMaintenanceError extends Error {}
const fail = (message: string): never => { throw new ResetMaintenanceError(message); };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const sameTarget = (a: ResetTarget,b: ResetTarget) => ['environment','databaseName','databaseOid','serverAddress','serverPort'].every((key)=>a[key as keyof ResetTarget]===b[key as keyof ResetTarget]);
const literal = (value: string) => `'${value.replaceAll("'","''")}'`;
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
import type { ResetExecutionInput, ResetOperation, ResetPhysicalTarget, VerifiedResetBackup } from '../../src/server/domain/environment-reset';
export type { ResetExecutionInput, VerifiedResetBackup } from '../../src/server/domain/environment-reset';
export type ResetEnvironment = ResetPhysicalTarget['environment'];
type ResetTarget = ResetPhysicalTarget;
type ResetOperationPlan = ResetOperation;
export interface ResetCoreBridge {
  validate(input: ResetExecutionInput): Promise<ResetOperation>;
  execute(input: ResetExecutionInput & { verifiedBackup: VerifiedResetBackup }): Promise<unknown>;
  read(requestId: string): Promise<ResetOperation>;
  complete(input: { requestId: string; restoreReceiptSha256: string }): Promise<unknown>;
}
export interface ResetServices {
  assertJobsStopped(): Promise<void>;
  isActive(): Promise<boolean>;
  stop(): Promise<void>;
  start(): Promise<void>;
}
export interface ResetMaintenanceConfig {
  environment: ResetEnvironment; runtimeUrl: string; operatorUrl: string;
  sharedDirectory: string; pgBin: string; artifactVerifier: string; services: ResetServices;
  assertSource(): Promise<void>;
}
interface Fingerprint { schema: string; schemaSections: Record<string,string>; tables: Array<{ name: string; rows: number; sha256: string }>; sequences: unknown[] }
interface FilesFingerprint { entries: Array<{ name: string; kind: 'directory' | 'file'; bytes: number; sha256?: string }>; bytes: number }
interface Journal {
  version: 1; requestId: string; target: ResetTarget; plan: ResetOperationPlan;
  phase: 'locked' | 'barrier_pending' | 'barrier' | 'backup_verified' | 'executing' | 'uploads_pending' | 'completed';
  connectionLimit: number; serviceWasActive: boolean; backup?: VerifiedResetBackup;
}

export function parseResetConnection(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { return fail('Connexion PostgreSQL invalide.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.search || url.hash || !/^\/[a-zA-Z0-9_]+$/.test(url.pathname)
    || !url.username || !url.password) fail('La connexion exige une cible PostgreSQL loopback explicite sans options URI.');
  return url;
}
function connection(url: URL, applicationName: string) {
  return new pg.Client({ connectionString: url.toString(), application_name: applicationName });
}
function commandEnvironment(url: URL, applicationName: string): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG'))) as NodeJS.ProcessEnv;
  return { ...inherited, PGHOST: url.hostname.replace(/^\[|\]$/g, ''), PGPORT: url.port || '5432',
    PGDATABASE: url.pathname.slice(1), PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password), PGAPPNAME: applicationName,
    PGOPTIONS: '', PGPASSFILE: '/dev/null' };
}
export async function runResetCommand(binary: string, args: string[], env: NodeJS.ProcessEnv = process.env, accepted = [0], signal?: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    // Ne jamais copier stderr : pg peut y inclure une URL, un SQL ou des données.
    const child = spawn(binary, args, { env, signal, stdio: ['ignore', 'ignore', 'ignore'] });
    child.once('error', () => reject(new ResetMaintenanceError(`Outil indisponible : ${path.basename(binary)}.`)));
    child.once('exit', (code) => code !== null && accepted.includes(code)
      ? resolve(code) : reject(new ResetMaintenanceError(`Échec du contrôle ${path.basename(binary)}.`)));
  });
}
async function fileDigest(file: string) {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) fail('Fichier régulier sans lien requis.');
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}
async function privateDirectory(directory: string, create = false) {
  if (!path.isAbsolute(directory)) fail('Chemin de maintenance absolu requis.');
  if (create) await mkdir(directory, { mode: 0o700, recursive: false });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0
    || (process.getuid && info.uid !== process.getuid()) || await realpath(directory) !== directory) {
    fail('Répertoire de maintenance privé non symbolique requis.');
  }
}
async function privateJson(file: string, value: unknown, replace = false) {
  const temporary = replace ? `${file}.${randomUUID()}.partial` : file;
  const descriptor = await open(temporary, 'wx', 0o600);
  try { await descriptor.writeFile(`${JSON.stringify(value, null, 2)}\n`); await descriptor.sync(); }
  finally { await descriptor.close(); }
  if (replace) await rename(temporary, file);
  const directory = await open(path.dirname(file), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}
async function readPrivateJson<T>(file: string): Promise<T> {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0
    || (process.getuid && info.uid !== process.getuid())) fail('Journal privé invalide.');
  return JSON.parse(await readFile(file, 'utf8')) as T;
}
async function exists(file: string) {
  try { await lstat(file); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
async function filesFingerprint(directory: string): Promise<FilesFingerprint> {
  const entries: FilesFingerprint['entries'] = [];
  let bytes = 0;
  async function walk(current: string, relative: string) {
    const info = await lstat(current);
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()) || /[\x00-\x1f]/.test(relative)) fail('Fichier uploads symbolique ou spécial refusé.');
    if (info.isDirectory()) {
      entries.push({ name: relative, kind: 'directory', bytes: 0 });
      for (const name of (await readdir(current)).sort()) await walk(path.join(current, name), path.posix.join(relative, name));
    } else {
      if (info.nlink !== 1) fail('Lien physique uploads refusé.');
      bytes += info.size;
      entries.push({ name: relative, kind: 'file', bytes: info.size, sha256: await fileDigest(current) });
    }
  }
  await walk(directory, '');
  return { entries, bytes };
}
async function databaseFingerprint(client: pg.Client): Promise<Fingerprint> {
  // pg_restore retire les trous d'attnum laissés par DROP COLUMN. Comparer
  // l'ordre relatif des colonnes vivantes et tous leurs attributs, sans ces trous.
  const schema = await client.query(`SELECT jsonb_build_object(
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
  )::text AS schema`);
  const tables: Fingerprint['tables'] = [];
  const names = await client.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
  await client.query('BEGIN READ ONLY');
  try {
    for (const { name } of names.rows) {
      const hash = createHash('sha256'); let count = 0;
      await client.query(`DECLARE reset_rows NO SCROLL CURSOR FOR SELECT to_jsonb(t)::text AS payload FROM public.${quote(name)} t ORDER BY to_jsonb(t)::text COLLATE "C"`);
      for (;;) {
        const rows = await client.query<{ payload: string }>('FETCH FORWARD 1000 FROM reset_rows');
        if (!rows.rowCount) break;
        for (const row of rows.rows) { hash.update(row.payload); hash.update('\n'); count++; }
      }
      await client.query('CLOSE reset_rows');
      tables.push({ name, rows: count, sha256: hash.digest('hex') });
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  const sequences = await client.query('SELECT sequencename,start_value,min_value,max_value,increment_by,cycle,cache_size,last_value FROM pg_sequences WHERE schemaname=\'public\' ORDER BY sequencename');
  return { schema: digest(schema.rows[0].schema), schemaSections: Object.fromEntries(Object.entries(JSON.parse(schema.rows[0].schema)).map(([key,value])=>[key,digest(JSON.stringify(value))])), tables, sequences: sequences.rows };
}

async function acquireFilesystemLocks(shared: string) {
  // fcntl.flock interoperable avec les scripts VPS flock, disponible sur Mac.
  const program = `import fcntl,os,sys\nfds=[]\nfor p in sys.argv[1:]:\n f=os.open(p,os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600)\n fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)\n fds.append(f)\nprint('locked',flush=True)\nsys.stdin.buffer.read()\n`;
  const child = spawn('python3', ['-c', program, path.join(shared, 'maintenance.lock'), path.join(shared, 'backup.lock')], { stdio: ['pipe', 'pipe', 'ignore'] });
  const controller = new AbortController(); let released = false;
  child.once('exit', () => { if (!released) controller.abort(); });
  await new Promise<void>((resolve, reject) => {
    child.once('error', () => reject(new ResetMaintenanceError('Verrou de maintenance indisponible.')));
    child.once('exit', () => reject(new ResetMaintenanceError('Une maintenance ou sauvegarde est déjà en cours.')));
    child.stdout.once('data', (data: Buffer) => data.toString().trim() === 'locked' ? resolve() : reject(new ResetMaintenanceError('Verrou invalide.')));
  });
  return { signal: controller.signal, assert: () => { if (controller.signal.aborted) fail('Verrou de maintenance perdu ; cible maintenue fermée.'); },
    release: () => new Promise<void>((resolve) => { released = true; if (child.exitCode !== null || child.signalCode !== null) return resolve(); child.once('exit', () => resolve()); child.stdin.end(); }) };
}

export async function runEnvironmentResetMaintenance(config: ResetMaintenanceConfig, input: ResetExecutionInput, core: ResetCoreBridge, resume = false, reopen = false): Promise<VerifiedResetBackup | null> {
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(input.requestId)) fail('Identifiant de demande invalide.');
  const runtime = parseResetConnection(config.runtimeUrl), operator = parseResetConnection(config.operatorUrl);
  if (runtime.host !== operator.host || runtime.pathname !== operator.pathname || runtime.username === operator.username) fail('Opérateur distinct sur la cible exacte requis.');
  const database = runtime.pathname.slice(1);
  if (database !== `tempo_${config.environment}` && !(config.environment === 'dev' && /^tempo_[a-z0-9_]+_test$/.test(database))) fail('Base incompatible avec l’environnement.');
  const shared = path.resolve(config.sharedDirectory);
  if (await realpath(shared) !== shared || !(await lstat(shared)).isDirectory()) fail('Racine partagée non symbolique requise.');
  const backupRoot = path.join(shared, 'reset-backups');
  if (!await exists(backupRoot)) await privateDirectory(backupRoot, true); else await privateDirectory(backupRoot);
  const operationDirectory = path.join(backupRoot, input.requestId), journalFile = path.join(operationDirectory, 'operation.json');
  const uploads = path.join(shared, `uploads-${config.environment}`), quarantine = path.join(operationDirectory, `uploads-${config.environment}.quarantine`);
  await config.assertSource();
  const lease = await acquireFilesystemLocks(shared);
  const control = connection(operator, `tempo-reset-control-${input.requestId}`);
  let connected = false, journal: Journal | undefined;
  try {
    await config.assertSource(); lease.assert();
    await control.connect(); connected = true;
    const metadata = await control.query(`SELECT d.oid::text AS oid,d.datconnlimit AS limit,pg_get_userbyid(d.datdba) AS owner,
      r.rolsuper AS runtime_super,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
      o.rolsuper AS operator_super,pg_has_role(r.oid,o.oid,'MEMBER') AS operator_member,
      current_database() AS database,host(inet_server_addr()) AS address,inet_server_port() AS port
      FROM pg_database d JOIN pg_roles r ON r.rolname=$1 JOIN pg_roles o ON o.rolname=current_user WHERE d.datname=current_database()`, [decodeURIComponent(runtime.username)]);
    const m = metadata.rows[0];
    if (!m || !m.operator_super || m.runtime_super || m.rolcreatedb || m.rolcreaterole || m.rolreplication || m.rolbypassrls || m.operator_member
      || m.owner !== decodeURIComponent(runtime.username) || m.database !== database
      || Number(m.port) !== Number(runtime.port || '5432') || !['127.0.0.1','::1'].includes(m.address)) fail('Privilèges opérateur/runtime incompatibles avec la maintenance.');
    const actual: ResetTarget = { environment: config.environment, databaseName: database, databaseOid: m.oid, serverAddress: m.address, serverPort: m.port };
    if (resume || reopen) {
      await privateDirectory(operationDirectory);
      journal = await readPrivateJson<Journal>(journalFile);
      if (journal.version !== 1 || journal.requestId !== input.requestId || !sameTarget(journal.target,actual)) fail('Journal d’une autre opération/cible.');
      const state = await core.read(input.requestId);
      if (reopen) {
        if (journal.phase==='executing' && !journal.backup) fail('Preuve précommit manquante.');
        if (!['locked','barrier_pending','barrier','backup_verified','executing'].includes(journal.phase) || !['prepared','cancelled','expired'].includes(state.status)) fail('Réouverture refusée : état précommit non établi.');
        if (journal.backup) { await verifyPinnedBackup(operationDirectory, journal.backup); const receipt = await readPrivateJson<{database: Fingerprint}>(path.join(operationDirectory,'restore-receipt.json')); if (JSON.stringify(receipt.database) !== JSON.stringify(await databaseFingerprint(control))) fail('La base a changé depuis la sauvegarde ; réouverture refusée.'); }
        await config.assertSource(); lease.assert(); await control.query(`ALTER DATABASE ${quote(database)} CONNECTION LIMIT ${Number(journal.connectionLimit)}`);
        lease.assert(); if (journal.serviceWasActive) await config.services.start();
        return journal.backup ?? null;
      }
      if (journal.phase === 'completed' && state.status === 'completed' && m.limit === journal.connectionLimit && (!journal.serviceWasActive || await config.services.isActive())) {
        const completedBackup=journal.backup;
        if (!completedBackup || state.restoreReceiptSha256!==completedBackup.restoreReceiptSha256) throw new ResetMaintenanceError('Reçu terminé incohérent.');
        await verifyPinnedBackup(operationDirectory,completedBackup); return completedBackup;
      }
      if (state?.status !== 'database_reset_uploads_pending' && state?.status !== 'completed') fail('Reprise refusée : le commit de remise à zéro n’est pas établi. Gardez la cible fermée et examinez le journal.');
      if (!journal.backup || state.restoreReceiptSha256 !== journal.backup.restoreReceiptSha256) fail('Preuve de sauvegarde différente de celle du commit.');
      // Les secrets ne sont jamais enregistrés. Une reprise nécessite l’accès
      // opérateur et le reçu durable lié au commit ; elle ne rejoue pas le nonce.
    } else {
      const plan = await core.validate(input);
      if (!sameTarget(plan.target,actual)) fail('La cible physique ne correspond pas à la demande.');
      await privateDirectory(operationDirectory, true);
      await config.services.assertJobsStopped();
      journal = { version: 1, requestId: input.requestId, target: actual, plan, phase: 'locked', connectionLimit: m.limit, serviceWasActive: await config.services.isActive() };
      await privateJson(journalFile, journal);
    }
    lease.assert();
    await config.services.assertJobsStopped();
    if (await config.services.isActive()) await config.services.stop();
    if (await config.services.isActive()) fail('Le service cible reste actif.');
    if (!resume) { journal.phase = 'barrier_pending'; await privateJson(journalFile, journal, true); }
    lease.assert();
    const filesSource=await exists(uploads)?uploads:resume && await exists(quarantine)?quarantine:fail('Dossier uploads/quarantaine absent.');
    const filesInfo=await lstat(filesSource);
    if (!filesInfo.isDirectory() || filesInfo.isSymbolicLink() || await realpath(filesSource)!==filesSource) fail('Dossier fichiers canonique requis.');
    if (filesInfo.dev !== (await lstat(operationDirectory)).dev) fail('Uploads et quarantaine doivent partager le même système de fichiers.');
    await control.query(`ALTER DATABASE ${quote(database)} CONNECTION LIMIT 0`);
    const others = await control.query<{ pid: number; superuser: boolean; application_name: string }>(`SELECT a.pid,r.rolsuper AS superuser,a.application_name FROM pg_stat_activity a JOIN pg_roles r ON r.rolname=a.usename WHERE a.datid=$1 AND a.pid<>pg_backend_pid()`, [m.oid]);
    for (const other of others.rows) {
      if (other.superuser) {
        if (other.application_name === `tempo-reset-core-${input.requestId}`) continue;
        fail('Une autre session opérateur utilise la cible ; aucune connexion privilégiée inconnue n’est interrompue.');
      }
      const terminated=await control.query('SELECT pg_terminate_backend($1,5000) AS terminated',[other.pid]);
      if(!terminated.rows[0].terminated) fail('Une connexion runtime ne s’est pas arrêtée.');
    }
    const remaining = await control.query('SELECT count(*)::integer AS count FROM pg_stat_activity a JOIN pg_roles r ON r.rolname=a.usename WHERE a.datid=$1 AND NOT r.rolsuper', [m.oid]);
    if (remaining.rows[0].count !== 0) fail('Connexions runtime encore actives.');
    if (!resume) {
      journal.phase = 'barrier'; await privateJson(journalFile, journal, true);
      const fresh = await core.validate(input);
      if (fresh.planDigest !== journal.plan.planDigest || !sameTarget(fresh.target,actual)) fail('La demande a changé pendant la fermeture de la cible.');
      journal.backup = await createVerifiedBackup(config, operator, control, journal.plan, operationDirectory, uploads, lease.signal);
      lease.assert();
      journal.phase = 'backup_verified'; await privateJson(journalFile, journal, true);
      journal.phase = 'executing'; await privateJson(journalFile, journal, true);
      lease.assert();
      await config.assertSource(); lease.assert();
      await verifyPinnedBackup(operationDirectory,journal.backup); lease.assert();
      await core.execute({ ...input, verifiedBackup: journal.backup });
      lease.assert();
      const committed = await core.read(input.requestId);
      if (committed?.status !== 'database_reset_uploads_pending' || committed.restoreReceiptSha256 !== journal.backup.restoreReceiptSha256) fail('Résultat du commit indéterminé ; cible maintenue fermée.');
      journal.phase = 'uploads_pending'; await privateJson(journalFile, journal, true);
    }
    lease.assert();
    const proof = journal.backup!;
    await verifyPinnedBackup(operationDirectory, proof);
    if (!await exists(quarantine)) {
      await filesFingerprint(uploads);
      await rename(uploads, quarantine);
    } else if (await exists(uploads) && (await readdir(uploads)).length) fail('Reprise refusée : de nouveaux fichiers sont présents dans uploads.');
    const restoredReceipt=await readPrivateJson<{uploads: FilesFingerprint}>(path.join(operationDirectory,'restore-receipt.json'));
    if (JSON.stringify(await filesFingerprint(quarantine))!==JSON.stringify(restoredReceipt.uploads)) fail('La quarantaine ne correspond pas aux fichiers sauvegardés.');
    if (!await exists(uploads)) await mkdir(uploads, { mode: 0o700 });
    if ((await filesFingerprint(uploads)).entries.length !== 1) fail('Le dossier uploads n’est pas vide.');
    lease.assert();
    await core.complete({ requestId: input.requestId, restoreReceiptSha256: proof.restoreReceiptSha256 });
    if ((await core.read(input.requestId))?.status !== 'completed') fail('La finalisation en base n’est pas établie.');
    lease.assert();
    // Journal durable avant réouverture : une reprise connaît la phase DB.
    journal.phase = 'completed'; await privateJson(journalFile, journal, true);
    await config.assertSource(); lease.assert();
    await control.query(`ALTER DATABASE ${quote(database)} CONNECTION LIMIT ${Number(journal.connectionLimit)}`);
    lease.assert();
    if (journal.serviceWasActive) await config.services.start();
    return proof;
  } catch (error) {
    // Pas de redémarrage aveugle : même une erreur réseau peut masquer un commit.
    // Le journal permet une reprise explicite, sans restaurer des données.
    if (error instanceof ResetMaintenanceError) throw error;
    throw new ResetMaintenanceError('Maintenance interrompue. Consultez le journal privé de l’opération ; ne rouvrez pas une cible dont l’état est incertain.');
  } finally {
    if (connected) await control.end();
    await lease.release();
  }
}

async function verifyPinnedBackup(directory: string, proof: VerifiedResetBackup) {
  const manifest = await readPrivateJson<VerifiedResetBackup>(path.join(directory, 'verified-backup.json'));
  if (JSON.stringify(manifest) !== JSON.stringify(proof)
    || await fileDigest(path.join(directory, 'database.dump')) !== proof.databaseDumpSha256
    || await fileDigest(path.join(directory, 'uploads.tar.gz')) !== proof.uploadsSha256
    || await fileDigest(path.join(directory, 'restore-receipt.json')) !== proof.restoreReceiptSha256) fail('La sauvegarde épinglée ou sa preuve a changé.');
}

async function createVerifiedBackup(config: ResetMaintenanceConfig, operator: URL, control: pg.Client, plan: ResetOperationPlan, directory: string, uploads: string, signal: AbortSignal): Promise<VerifiedResetBackup> {
  const env = commandEnvironment(operator, `tempo-reset-backup-${plan.requestId}`);
  const dump = path.join(directory, 'database.dump'), archive = path.join(directory, 'uploads.tar.gz');
  const sourceFiles = await filesFingerprint(uploads);
  const size = await control.query('SELECT pg_database_size(current_database())::text AS bytes');
  const disk = await statfs(directory);
  if (Number(disk.bavail) * Number(disk.bsize) < Number(size.rows[0].bytes) * 2 + sourceFiles.bytes * 3 + 64 * 1024 * 1024) fail('Espace insuffisant pour sauvegarde et restauration de contrôle.');
  const sourceDatabase = await databaseFingerprint(control);
  await runResetCommand(path.join(config.pgBin, 'pg_dump'), ['-Fc', '--file', dump], env, [0], signal);
  await chmod(dump, 0o600);
  await runResetCommand('tar', ['-czf', archive, '-C', config.sharedDirectory, `uploads-${config.environment}`], { ...process.env, COPYFILE_DISABLE: '1', TAR_OPTIONS: '' }, [0], signal);
  await chmod(archive, 0o600);
  const databaseDumpSha256 = await fileDigest(dump), uploadsSha256 = await fileDigest(archive);
  const checksum = await open(`${archive}.sha256`, 'wx', 0o600);
  try { await checksum.writeFile(`${uploadsSha256}  ${archive}\n`); } finally { await checksum.close(); }
  const restoredDirectory = path.join(directory, 'restore-uploads');
  await mkdir(restoredDirectory, { mode: 0o700 });
  await runResetCommand('python3', [config.artifactVerifier, 'uploads', archive, config.environment, restoredDirectory], process.env, [0], signal);
  const restoredFiles = await filesFingerprint(path.join(restoredDirectory, `uploads-${config.environment}`));
  if (JSON.stringify(sourceFiles) !== JSON.stringify(restoredFiles)
    || JSON.stringify(sourceFiles) !== JSON.stringify(await filesFingerprint(uploads))) fail('La restauration des fichiers diffère de la source fermée.');
  const restoreName = `tempo_reset_restore_${randomUUID().replaceAll('-', '')}_test`;
  const adminUrl = new URL(operator); adminUrl.pathname = '/postgres';
  const admin = connection(adminUrl, `tempo-reset-restore-${plan.requestId}`);
  let created = false, restoreClient: pg.Client | undefined;
  await admin.connect();
  try {
    const properties=(await control.query(`SELECT pg_get_userbyid(datdba) AS owner,pg_encoding_to_char(encoding) AS encoding,datcollate AS collate,datctype AS ctype,datlocprovider AS provider,coalesce(to_jsonb(d)->>'datlocale',to_jsonb(d)->>'daticulocale') AS locale FROM pg_database d WHERE datname=current_database()`)).rows[0];
    const grants=(await control.query(`SELECT pg_get_userbyid(a.grantor) AS grantor,CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,a.privilege_type AS privilege,a.is_grantable AS grantable FROM pg_database d CROSS JOIN LATERAL aclexplode(coalesce(d.datacl,acldefault('d',d.datdba))) a WHERE datname=current_database() ORDER BY a.grantee,a.privilege_type`)).rows;
    const provider=properties.provider==='c'?'libc':properties.provider==='i'?'icu':properties.provider==='b'?'builtin':fail('Fournisseur de locale PostgreSQL inconnu.');
    const locale=provider==='libc'?'':` ${provider==='icu'?'ICU_LOCALE':'BUILTIN_LOCALE'} ${literal(properties.locale)}`;
    await admin.query(`CREATE DATABASE ${quote(restoreName)} OWNER ${quote(properties.owner)} TEMPLATE template0 ENCODING ${literal(properties.encoding)} LC_COLLATE ${literal(properties.collate)} LC_CTYPE ${literal(properties.ctype)} LOCALE_PROVIDER ${provider}${locale}`); created = true;
    await admin.query(`SET ROLE ${quote(properties.owner)}`);
    try {
      await admin.query(`REVOKE ALL ON DATABASE ${quote(restoreName)} FROM PUBLIC`);
      await admin.query(`REVOKE ALL ON DATABASE ${quote(restoreName)} FROM ${quote(properties.owner)}`);
      for (const grant of grants) {
        if (grant.grantor!==properties.owner || !['CONNECT','CREATE','TEMPORARY'].includes(grant.privilege)) fail('ACL de base non reproductible sous son propriétaire.');
        await admin.query(`GRANT ${grant.privilege} ON DATABASE ${quote(restoreName)} TO ${grant.grantee==='PUBLIC'?'PUBLIC':quote(grant.grantee)}${grant.grantable?' WITH GRANT OPTION':''}`);
      }
    } finally { await admin.query('RESET ROLE'); }
    const restoreUrl = new URL(operator); restoreUrl.pathname = `/${restoreName}`;
    await runResetCommand(path.join(config.pgBin, 'pg_restore'), ['--exit-on-error', '--dbname', restoreName, dump], commandEnvironment(restoreUrl, `tempo-reset-restore-${plan.requestId}`), [0], signal);
    restoreClient = connection(restoreUrl, `tempo-reset-restore-${plan.requestId}`); await restoreClient.connect();
    const restoredDatabase = await databaseFingerprint(restoreClient);
    if (JSON.stringify(sourceDatabase) !== JSON.stringify(restoredDatabase)) { const sections=Object.keys(sourceDatabase.schemaSections).filter(key=>sourceDatabase.schemaSections[key]!==restoredDatabase.schemaSections[key]); const tables=sourceDatabase.tables.filter((row,i)=>JSON.stringify(row)!==JSON.stringify(restoredDatabase.tables[i])).map(row=>row.name); fail(`La base restaurée diffère : schéma [${sections.join(',')}], tables [${tables.join(',')}], séquences ${JSON.stringify(sourceDatabase.sequences)!==JSON.stringify(restoredDatabase.sequences)}.`); }
    if (JSON.stringify(sourceDatabase) !== JSON.stringify(await databaseFingerprint(control))) fail('La base cible a changé pendant la sauvegarde.');
    const maintenancePermissions=(await restoreClient.query(`SELECT p.proname AS name,has_function_privilege($1,p.oid,'EXECUTE') AS runtime,EXISTS(SELECT FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname IN ('tempo_reset_operator','tempo_consume_reset') ORDER BY p.proname`,[properties.owner])).rows;
    if (maintenancePermissions.length!==2 || maintenancePermissions.some(row=>row.runtime || row.public)) fail('La restauration expose une fonction de maintenance au runtime/PUBLIC.');
    const verifiedAt = new Date().toISOString();
    const receipt = { version: 1, operationId: plan.requestId, target: plan.target, restoreDatabase: restoreName,
      restored: true, maintenancePermissions, databaseProperties: properties, databaseGrants: grants, databaseDumpSha256, uploadsSha256, database: sourceDatabase, uploads: sourceFiles,
      verifiedAt, release: plan.release, planDigest: plan.planDigest, schemaDigest: plan.schemaDigest };
    const receiptFile = path.join(directory, 'restore-receipt.json'); await privateJson(receiptFile, receipt);
    const proof: VerifiedResetBackup = { operationId: plan.requestId, requestId: plan.requestId,
      environment: plan.target.environment, database: plan.target.databaseName, databaseOid: plan.target.databaseOid,
      organizationId: plan.organizationId, actorId: plan.actorId, release: plan.release,
      schemaDigest: plan.schemaDigest, planDigest: plan.planDigest, databaseDumpSha256, uploadsSha256,
      restoreReceiptSha256: await fileDigest(receiptFile), verifiedAt,
      retentionUntil: new Date(Date.now() + 91 * 24 * 60 * 60 * 1000).toISOString() };
    await privateJson(path.join(directory, 'verified-backup.json'), proof);
    return proof;
  } finally {
    if (restoreClient) await restoreClient.end();
    try {
      if (created) {
        // end() confirme la socket locale fermée ; le backend PostgreSQL peut
        // apparaître brièvement encore dans pg_stat_activity. Jamais FORCE.
        let count=1;
        for(let attempt=0;attempt<80;attempt++) {
          count=(await admin.query('SELECT count(*)::integer AS count FROM pg_stat_activity WHERE datname=$1',[restoreName])).rows[0].count;
          if(count===0) break;
          await new Promise(resolve=>setTimeout(resolve,25));
        }
        if(count!==0) fail('Connexions inattendues dans la base de contrôle : nettoyage refusé.');
        await admin.query(`DROP DATABASE ${quote(restoreName)}`);
      }
      await rm(restoredDirectory, { recursive: true });
    } finally { await admin.end(); }
  }
}
