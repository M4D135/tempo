// Garde de retrait du Basic Auth de DEV : le VRAI script est exécuté, avec `curl`,
// `psql` et `node` pris sur le PATH. Aucun réseau, aucune base servie, aucun VPS.
//
// Les stubs reproduisent le COMPORTEMENT RÉEL des binaires, pas un format inventé :
//   - curl écrit le CORPS dans le fichier donné par `--output` et le STATUT seul
//     sur la sortie standard (un curl réel écrit le corps AVANT write-out : le
//     mode `body_to_stdout` le prouve et doit faire échouer la garde) ;
//   - psql lit sa requête sur l'entrée standard et ne reçoit la connexion que par
//     l'environnement libpq.
// Les identifiants sont synthétiques. Les arguments sont inspectés SANS être
// enregistrés lorsqu'ils contiennent un secret.
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';

const GUARD = 'deploy/vps/check-identity-transition.sh';
const guardPath = resolve(process.cwd(), GUARD);

const READ_TOKEN = 'jeton-de-lecture-synthese';
const HOST_TOKEN = 'jeton-hote-synthese';
const DB_USER = 'tempo_dev_ro';
const DB_PASSWORD = 'Synth3tic-Passw0rd-Secrete';
const DB_URL = `postgresql://${DB_USER}:${DB_PASSWORD}@127.0.0.1:55440/tempo_dev`;
const ADMIN_LOGIN = 'admin';
const ADMIN_ORG = 'acme';

type ProbeMode = 'faithful' | 'body_to_stdout' | 'no_body_file';

interface Probe {
  status: string;
  body: string;
  exit?: number;
  mode?: ProbeMode;
}

interface DbState {
  subjects?: number;
  ordinaryHashes?: number;
  adminRows?: number;
  adminSuperAdmin?: boolean;
  adminEmail?: string;
  adminOrganization?: string;
  adminStatus?: string;
  adminDeleted?: boolean;
  adminSubject?: string | null;
  adminHash?: string | null;
  ordinarySource?: string | null;
}

let dir = '';
let bin = '';
let envProd = '';
let envDev = '';
let stamp = '';
let fixture = '';
let argvLog = '';
let psqlLog = '';
let databaseFixture = '';

function writeFixtures(probe: Probe, db: DbState) {
  envProd = join(dir, 'env.prod');
  envDev = join(dir, 'env.dev');
  stamp = join(dir, 'dev-anonymized.stamp');
  fixture = join(dir, 'probe-fixture.env');
  argvLog = join(dir, 'curl.argv');
  psqlLog = join(dir, 'psql.argv');

  writeFileSync(envProd, [
    'TEMPO_ENV=prod',
    'TEMPO_IDENTITY_AUTHORITY=shared',
    'TEMPO_IDENTITY_AUTHORITY_HOST=1',
    `TEMPO_IDENTITY_AUTHORITY_TOKEN=${READ_TOKEN}`,
    `TEMPO_IDENTITY_HOST_TOKEN=${HOST_TOKEN}`,
  ].join('\n'));
  writeFileSync(envDev, [
    'TEMPO_ENV=dev',
    'TEMPO_IDENTITY_AUTHORITY=shared',
    `TEMPO_IDENTITY_AUTHORITY_TOKEN=${READ_TOKEN}`,
    'TEMPO_IDENTITY_AUTHORITY_URL=http://127.0.0.1:3400',
    `DATABASE_URL=${DB_URL}`,
    `TEMPO_DEV_ADMIN_LOGIN=${ADMIN_LOGIN}`,
    `TEMPO_DEV_ADMIN_ORG=${ADMIN_ORG}`,
  ].join('\n'));
  writeFileSync(stamp, 'database=tempo_dev\nat=2026-10-23T00:00:00Z\nanonymized=1\n');
  writeFileSync(fixture, [
    `STATUS=${probe.status}`,
    `BODY=${probe.body}`,
    `EXIT=${probe.exit ?? 0}`,
    `MODE=${probe.mode ?? 'faithful'}`,
  ].join('\n'));
  writeFileSync(argvLog, '');
  writeFileSync(psqlLog, '');
  databaseFixture = join(dir, 'database-fixture.json');
  writeFileSync(databaseFixture, JSON.stringify(db));

  // ── curl réel : corps vers --output, statut seul sur stdout, exit honoré ────
  writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bash
set -euo pipefail
[ \"$1\" = '-q' ] || exit 11
[ \"$2\" = '--noproxy' ] || exit 12
[ \"$3\" = '*' ] || exit 13
for a in "$@"; do
  case "$a" in
    *'${READ_TOKEN}'*) printf 'SECRET_IN_ARGV\\n' >> '${argvLog}' ;;
    *) printf 'ARGV %s\\n' "$a" >> '${argvLog}' ;;
  esac
done
config='' ; output=''
args=("$@")
for ((i=0;i<\${#args[@]};i++)); do
  case "\${args[i]}" in
    --config) config="\${args[i+1]}" ;;
    --output) output="\${args[i+1]}" ;;
  esac
done
[ -n "$config" ] || { echo 'curl: pas de fichier de configuration' >&2; exit 6; }
[ -s "$config" ] || { echo 'curl: fichier de configuration vide' >&2; exit 6; }
grep -q 'authorization: Bearer ${READ_TOKEN}' "$config" || { echo 'curl: jeton absent de la configuration' >&2; exit 7; }
grep -q 'url = "http://127.0.0.1:3400/api/internal/identity/identities/get-status"' "$config" \\
  || { echo 'curl: URL de sonde inattendue' >&2; exit 8; }
grep -q 'write-out = "%{http_code}"' "$config" \\
  || { echo 'curl: write-out doit porter le statut seul' >&2; exit 9; }
status=$(sed -n 's/^STATUS=//p' '${fixture}')
body=$(sed -n 's/^BODY=//p' '${fixture}')
ec=$(sed -n 's/^EXIT=//p' '${fixture}')
mode=$(sed -n 's/^MODE=//p' '${fixture}')
case "$mode" in
  faithful)
    [ -n "$output" ] || { echo 'curl: --output requis' >&2; exit 10; }
    printf '%s' "$body" > "$output"
    printf '%s' "$status"
    ;;
  body_to_stdout)
    # Comportement d'un curl sans --output : le corps EST écrit avant write-out.
    printf '%s%s' "$body" "$status"
    ;;
  no_body_file)
    printf '%s' "$status"
    ;;
esac
exit "$ec"
`);

  // SQL exécuté contre des lignes de fixture SQLite, et non un compteur choisi
  // selon le texte de la requête : ôter un prédicat de la garde casse les tests.
  // SQLite ne valide pas libpq/PostgreSQL : cette limite est explicitement séparée
  // de la vérification locale PostgreSQL de la livraison.
  writeFileSync(join(bin, 'psql'), `#!/usr/bin/env python3
import json, os, pathlib, re, sqlite3, stat, sys
args=sys.argv[1:]
with open(${JSON.stringify(psqlLog)}, 'a') as log:
    for arg in args:
        log.write(('SECRET_IN_ARGV' if ${JSON.stringify(DB_PASSWORD)} in arg or 'postgresql://' in arg or 'postgres://' in arg else 'ARGV '+arg)+'\\n')
def fail():
    print('fixture psql : contrat de connexion ou SQL invalide', file=sys.stderr)
    sys.exit(3)
if '-X' not in args or '-w' not in args or os.environ.get('PGPASSWORD'):
    fail()
if os.environ.get('PGSERVICE') or os.environ.get('PGSERVICEFILE') or os.environ.get('PGHOSTADDR'):
    fail()
if os.environ.get('PGHOST') != '127.0.0.1' or os.environ.get('PGPORT') != '55440' or os.environ.get('PGDATABASE') != 'tempo_dev' or os.environ.get('PGUSER') != ${JSON.stringify(DB_USER)}:
    fail()
if os.environ.get('PGSSLMODE') not in ['prefer', 'disable', 'require']:
    fail()
pgpass=pathlib.Path(os.environ.get('PGPASSFILE',''))
if not pgpass.is_file() or stat.S_IMODE(pgpass.stat().st_mode) != 0o600 or stat.S_IMODE(pgpass.parent.stat().st_mode) != 0o700:
    fail()
# Vérifie le mot de passe décodé attendu sans l'écrire dans les journaux.
expected='127.0.0.1:55440:tempo_dev:'+${JSON.stringify(DB_USER)}+':'+${JSON.stringify(DB_PASSWORD)}+'\\n'
if pgpass.read_text() != expected:
    fail()
if 'default_transaction_read_only=on' not in os.environ.get('PGOPTIONS',''):
    fail()
sql=sys.stdin.read()
if 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;' not in sql:
    fail()
variables={}
for index,arg in enumerate(args):
    if arg=='-v':
        key,value=args[index+1].split('=',1)
        variables[key]=value
for key,value in variables.items():
    sql=sql.replace(":'"+key+"'", "'"+value.replace("'","''")+"'")
sql=sql.replace('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;', '').replace('COMMIT;', '').strip().rstrip(';')
state=json.loads(pathlib.Path(${JSON.stringify(databaseFixture)}).read_text())
db=sqlite3.connect(':memory:')
db.execute("ATTACH DATABASE ':memory:' AS public")
db.executescript("""CREATE TABLE public.IdentitySubject(id TEXT);
CREATE TABLE public.Organization(id TEXT, slug TEXT);
CREATE TABLE public.User(id TEXT, organizationId TEXT, identitySource TEXT, passwordHash TEXT, deletedAt TEXT, status TEXT, isSuperAdmin BOOLEAN, identitySubjectId TEXT, email TEXT);""")
db.execute('INSERT INTO public.Organization VALUES (?,?)', ('org-acme','acme'))
for n in range(state.get('subjects',0)):
    db.execute('INSERT INTO public.IdentitySubject VALUES (?)', ('subject-'+str(n),))
for n in range(state.get('ordinaryHashes',0)):
    db.execute('INSERT INTO public.User VALUES (?,?,?,?,?,?,?,?,?)', ('ordinary-'+str(n),'org-acme',state.get('ordinarySource','local'),'independently-salted-hash-'+str(n),None,'ACTIVE',False,None,'ordinary-'+str(n)))
for n in range(state.get('adminRows',1)):
    db.execute('INSERT INTO public.User VALUES (?,?,?,?,?,?,?,?,?)', ('admin-'+str(n),state.get('adminOrganization','org-acme'),'dev-local',state.get('adminHash','synthetic-bcrypt-hash'), '2026-01-01' if state.get('adminDeleted') else None,state.get('adminStatus','ACTIVE'),state.get('adminSuperAdmin',True),state.get('adminSubject'),state.get('adminEmail','admin')))
try:
    rows=db.execute(sql).fetchall()
except Exception:
    fail()
for row in rows:
    print('|'.join(str(value) for value in row))
`);

  chmodSync(join(bin, 'curl'), 0o755);
  chmodSync(join(bin, 'psql'), 0o755);
}

function runGuard(mutate?: (files: { envDev: string; stamp: string }) => void) {
  mutate?.({ envDev, stamp });
  const result = spawnSync('bash', [guardPath, '--env-prod', envProd, '--env-dev', envDev, '--stamp', stamp], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
  });
  return { status: result.status, stderr: result.stderr ?? '', stdout: result.stdout ?? '' };
}

function readLog(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

function identityPreparationReceipt(overrides: Record<string, string> = {}): string {
  return Object.entries({
    preparation: 'identity-preserving-data-v1', completed: '1', database: 'tempo_dev',
    host: '127.0.0.1', port: '55440', organization: 'org-acme', digest: 'a'.repeat(64),
    at: '2026-10-23T00:00:00.000Z', ...overrides,
  }).map(([key, value]) => `${key}=${value}`).join('\n') + '\n';
}

function setIdentityPreparationReceipt(contents = identityPreparationReceipt()) {
  writeFileSync(stamp, contents, { mode: 0o600 });
  chmodSync(stamp, 0o600);
}

const HEALTHY: Probe = { status: '404', body: '{"error":"unknown_subject"}' };
const CLEAN_DB: DbState = { subjects: 0, ordinaryHashes: 0, adminRows: 1, adminSuperAdmin: true };

describe('garde de retrait du Basic Auth de DEV', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'identity-guard-'));
    bin = join(dir, 'bin');
    mkdirSync(bin);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('sonde une vraie route POST get-status et utilise le même chemin que le client', () => {
    const script = readFileSync(guardPath, 'utf8');
    const endpoint = script.match(/\/api\/internal\/identity\/[a-z/-]+/)?.[0];
    expect(endpoint).toBeTruthy();
    // Le fichier route est résolu depuis le chemin trouvé dans la garde. Un
    // littéral fictif dans curl ou son stub ne peut donc pas rendre ce test vert.
    const route = readFileSync(resolve(process.cwd(), 'src/app' + endpoint + '/route.ts'), 'utf8');
    expect(route).toMatch(/export\s+async\s+function\s+POST\(/);
    expect(route).toMatch(/identityRoute\('get-status',\s*request\)/);
    // La sonde reste une POST authentifiée portant un sujet : une GET, ou une
    // requête sans corps, ne prouverait rien du manipulateur.
    expect(script).toMatch(/request\s*=\s*"POST"/);
    expect(script).toContain('subjectId');

    // Le client ne porte plus un chemin dans son appel, mais un IDENTIFIANT
    // d'opération typé ; le chemin vient de la table du contrat, en `config.ts`.
    // C'est cette table qu'il faut résoudre ici : recoller le préfixe devant
    // l'identifiant aurait produit `/api/internal/identityget-status` et fait
    // échouer la garde pour une raison qui n'était pas la sienne.
    const client = readFileSync(resolve(process.cwd(), 'src/server/identity/authority.ts'), 'utf8');
    const clientOperation = client.match(/rawPost\('([^']+)',\s*\{ subjectId \}\)/)?.[1];
    expect(clientOperation).toBe('get-status');

    const contract = readFileSync(resolve(process.cwd(), 'src/server/identity/config.ts'), 'utf8');
    const prefix = contract.match(/AUTHORITY_API_PREFIX\s*=\s*'([^']+)'/)?.[1];
    const operations = contract.match(/AUTHORITY_OPERATIONS\s*=\s*\{([\s\S]*?)\n\}/)?.[1];
    const clientPath = operations?.match(new RegExp(`'?${clientOperation}'?\\s*:\\s*'([^']+)'`))?.[1];

    expect(prefix).toBe('/api/internal/identity');
    expect(clientPath).toBe('/identities/get-status');
    // Garde, client et fichier Next doivent désigner LITTÉRALEMENT la même route.
    expect(endpoint).toBe('/api/internal/identity/identities/get-status');
    expect(endpoint).toBe(`${prefix}${clientPath}`);
  });

  it('accepte une transition réellement vérifiée : sonde 404 avec le corps attendu', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const result = runGuard();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  // ── P1 : le format de sortie de curl n'est pas inventé ──────────────────────
  it('refuse un curl qui écrit le corps sur la sortie standard, comme le fait le vrai curl', () => {
    writeFixtures({ ...HEALTHY, mode: 'body_to_stdout' }, CLEAN_DB);
    const result = runGuard();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('aucun statut HTTP');
  });

  it('refuse une sonde dont le fichier de corps reste vide', () => {
    writeFixtures({ ...HEALTHY, mode: 'no_body_file' }, CLEAN_DB);
    const result = runGuard();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('corps attendu');
  });

  it('refuse une erreur de transport même accompagnée d’un statut', () => {
    writeFixtures({ ...HEALTHY, exit: 7 }, CLEAN_DB);
    const result = runGuard();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('erreur de transport');
  });

  it('exige que le corps soit un objet JSON exact, pas une simple sous-chaîne', () => {
    for (const body of [
      '{"error":"unknown_subject","extra":1}',
      '{"message":"unknown_subject"}',
      '{"error":"unknown_subjectx"}',
      '{"error":"unknown_subject "}',
      '{"error":{"nested":"unknown_subject"}}',
      '{"errors":["unknown_subject"]}',
      '<html>404 Not Found</html>',
      'unknown_subject',
      '',
      'not json at all',
    ]) {
      writeFixtures({ ...HEALTHY, body }, CLEAN_DB);
      const result = runGuard();
      expect(result.status, `corps ${body || '(vide)'}`).toBe(1);
      expect(result.stderr).toContain('corps attendu');
    }
  });

  it('accepte le corps attendu quel que soit l’ordre ou l’espace des clés', () => {
    writeFixtures({ ...HEALTHY, body: '{ "error" : "unknown_subject" }' }, CLEAN_DB);
    expect(runGuard().status).toBe(0);
  });

  it('refuse quand le runtime rejette le jeton configuré (403), même sans réseau', () => {
    writeFixtures({ status: '403', body: '{"error":"forbidden"}' }, CLEAN_DB);
    const result = runGuard();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('403');
  });

  it('refuse 401, 400, 429, un statut à deux chiffres et une absence de réponse', () => {
    for (const probe of [
      { status: '401', body: '{"error":"invalid_token"}' },
      { status: '400', body: '{"error":"invalid_input"}' },
      { status: '429', body: '{"error":"rate_limited"}' },
      { status: '200', body: '{"status":"ACTIVE","version":1}' },
      { status: '44', body: '' },
      { status: '', body: '' },
    ]) {
      writeFixtures(probe, CLEAN_DB);
      const result = runGuard();
      expect(result.status, `sonde ${probe.status}`).toBe(1);
    }
  });

  // ── P1 : aucun secret en argv, connexion imposée lecture seule ──────────────
  it('ne fait jamais transiter le jeton par les arguments visibles de curl', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    expect(runGuard().status).toBe(0);
    const log = readLog(argvLog);
    expect(log).not.toContain('SECRET_IN_ARGV');
    expect(log).not.toContain(READ_TOKEN);
    expect(log).toContain('--output');
  });

  it('ne fait jamais transiter l’URL ni le mot de passe de base par les arguments de psql', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    expect(runGuard().status).toBe(0);
    const log = readLog(psqlLog);
    expect(log).not.toContain('SECRET_IN_ARGV');
    expect(log).not.toContain(DB_PASSWORD);
    expect(log).not.toContain('postgresql://');
    expect(log).toContain('ARGV -X');
    expect(log).toContain('ARGV -w');
  });

  it('refuse une garde qui passerait le mot de passe par PGPASSWORD', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const result = spawnSync('bash', [guardPath, '--env-prod', envProd, '--env-dev', envDev, '--stamp', stamp], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, PGPASSWORD: 'mot-de-passe-herite' },
    });
    // L'héritage est purgé par la garde : la vérification doit quand même passer.
    expect(result.stderr).not.toContain('PGPASSWORD');
    expect(result.status).toBe(0);
  });

  // ── P1 : DEV ne peut pas être validé comme hôte ─────────────────────────────
  it('refuse un développement déclaré hôte du magasin', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const result = runGuard(({ envDev }) => writeFileSync(envDev, `${readFileSync(envDev, 'utf8')}\nTEMPO_IDENTITY_AUTHORITY_HOST=1\n`));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('jamais hôte');
  });

  it.each(['TRUE', ' yes ', 'On'])('refuse toute déclaration de rôle hôte (%s)', (value) => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const result = runGuard(({ envDev }) => writeFileSync(envDev, `${readFileSync(envDev, 'utf8')}\nTEMPO_IDENTITY_AUTHORITY_HOST=${value}\n`));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('jamais hôte');
  });

  it('refuse un runtime de développement qui ne se déclare pas dev', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const result = runGuard(({ envDev }) => writeFileSync(
      envDev,
      readFileSync(envDev, 'utf8').replace('TEMPO_ENV=dev', 'TEMPO_ENV=production'),
    ));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('TEMPO_ENV=dev');
  });

  it('refuse un unique compte ordinaire portant encore l’ancien mot de passe', () => {
    writeFixtures(HEALTHY, { ...CLEAN_DB, ordinaryHashes: 1 });
    const result = runGuard();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('empreinte locale');
  });

  it('refuse un client DEV détenant le jeton d’écriture', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const result = runGuard(({ envDev }) => writeFileSync(envDev, `${readFileSync(envDev, 'utf8')}\nTEMPO_IDENTITY_HOST_TOKEN=${HOST_TOKEN}\n`));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('jeton d’écriture');
  });

  it('refuse des jetons de lecture différents entre DEV et PROD', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const result = runGuard(({ envDev }) => writeFileSync(
      envDev,
      readFileSync(envDev, 'utf8').replace(`TEMPO_IDENTITY_AUTHORITY_TOKEN=${READ_TOKEN}`, 'TEMPO_IDENTITY_AUTHORITY_TOKEN=autre-jeton'),
    ));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('différent');
  });

  // ── P2 : le compte admin « prêt » doit être réellement utilisable ───────────
  it('refuse un compte admin local non super-administrateur', () => {
    writeFixtures(HEALTHY, { ...CLEAN_DB, adminSuperAdmin: false });
    const result = runGuard();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('non éligible');
  });

  it('refuse l’absence de compte admin local dédié', () => {
    writeFixtures(HEALTHY, { ...CLEAN_DB, adminRows: 0 });
    const result = runGuard();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('absent ou multiple');
  });

  it('refuse plusieurs comptes admin locaux', () => {
    writeFixtures(HEALTHY, { ...CLEAN_DB, adminRows: 2, adminSuperAdmin: false });
    const result = runGuard();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('absent ou multiple');
  });

  it('refuse une organisation du compte admin local non configurée', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const result = runGuard(({ envDev }) => writeFileSync(
      envDev,
      readFileSync(envDev, 'utf8').replace(`TEMPO_DEV_ADMIN_ORG=${ADMIN_ORG}`, 'TEMPO_DEV_ADMIN_ORG='),
    ));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('TEMPO_DEV_ADMIN_ORG');
  });

  it('refuse une attestation d’anonymisation qui ne porte pas sur cette base', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const result = runGuard(({ stamp: stampPath }) => writeFileSync(
      stampPath,
      'database=tempo_staging\nat=2026-10-23T00:00:00Z\nanonymized=1\n',
    ));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('attestation d’anonymisation');
  });

  it('refuse une autorité hébergée ailleurs que sur le port applicatif existant', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const result = runGuard(({ envDev }) => writeFileSync(
      envDev,
      readFileSync(envDev, 'utf8').replace(
        'TEMPO_IDENTITY_AUTHORITY_URL=http://127.0.0.1:3400',
        'TEMPO_IDENTITY_AUTHORITY_URL=http://127.0.0.1:9999',
      ),
    ));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('127.0.0.1:3400');
  });

  it('refuse tant que le magasin de la copie DEV n’est pas vide', () => {
    writeFixtures(HEALTHY, { ...CLEAN_DB, subjects: 7 });
    const result = runGuard();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('magasin');
  });

  it('refuse une URL de base invalide plutôt que de deviner une connexion', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const result = runGuard(({ envDev }) => writeFileSync(
      envDev,
      readFileSync(envDev, 'utf8').replace(`DATABASE_URL=${DB_URL}`, 'DATABASE_URL=postgres://sans-base'),
    ));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('invalide');
  });

  it('ne journalise aucun secret dans le diagnostic', () => {
    writeFixtures({ status: '403', body: '{"error":"forbidden"}' }, CLEAN_DB);
    const result = runGuard();
    expect(result.status).toBe(1);
    for (const secret of [READ_TOKEN, HOST_TOKEN, DB_PASSWORD, DB_URL]) {
      expect(result.stderr).not.toContain(secret);
      expect(result.stdout).not.toContain(secret);
    }
  });
  it.each([
    ['mauvais identifiant', { adminEmail: 'ancien-admin' }],
    ['autre organisation', { adminOrganization: 'autre-org' }],
    ['désactivé', { adminStatus: 'DISABLED' }],
    ['archivé', { adminDeleted: true }],
    ['rattaché au magasin commun', { adminSubject: 'subject-x' }],
    ['empreinte absente', { adminHash: null }],
    ['empreinte vide', { adminHash: '' }],
  ] as const)('refuse un admin local %s sur des lignes réelles de fixture', (_label, state) => {
    writeFixtures(HEALTHY, { ...CLEAN_DB, ...state });
    expect(runGuard().status).toBe(1);
  });

  it('refuse aussi un hash ordinaire dont la source est NULL', () => {
    writeFixtures(HEALTHY, { ...CLEAN_DB, ordinaryHashes: 1, ordinarySource: null });
    expect(runGuard().status).toBe(1);
  });

  it('refuse les anciens hashes même s’ils sont tous différents', () => {
    writeFixtures(HEALTHY, { ...CLEAN_DB, ordinaryHashes: 2 });
    expect(runGuard().status).toBe(1);
  });

  it.each(['schema=autre', 'host=localhost', 'options=-csearch_path=autre', 'schema=public&schema=autre'])('refuse un paramètre d’URL non pris en charge : %s', (query) => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const result = runGuard(({ envDev }) => writeFileSync(envDev,
      readFileSync(envDev, 'utf8').replace(DB_URL, DB_URL + '?' + query)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('paramètres non pris en charge');
  });

  it('accepte les options Prisma sans changer la cible et applique sslmode', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const result = runGuard(({ envDev }) => writeFileSync(envDev,
      readFileSync(envDev, 'utf8').replace(DB_URL, DB_URL + '?schema=public&sslmode=require&connection_limit=4&pool_timeout=10')));
    expect(result.status).toBe(0);
  });

  it('ne transforme pas un identifiant admin configuré vide en un autre compte', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const result = runGuard(({ envDev }) => writeFileSync(envDev,
      readFileSync(envDev, 'utf8').replace('TEMPO_DEV_ADMIN_LOGIN=admin', 'TEMPO_DEV_ADMIN_LOGIN=')));
    expect(result.status).toBe(1);
  });

  it('purge les paramètres libpq hérités pouvant détourner la cible', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const result = spawnSync('bash', [guardPath, '--env-prod', envProd, '--env-dev', envDev, '--stamp', stamp], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, PGSERVICE: 'unexpected', PGSERVICEFILE: '/absent', PGHOSTADDR: '192.0.2.1', PGOPTIONS: '-c default_transaction_read_only=off' },
    });
    expect(result.status).toBe(0);
  });

  it('vérifie avec curl réel que --output sépare le corps du write-out, sans serveur', () => {
    const source = join(dir, 'source.json');
    const body = join(dir, 'real-curl-body.json');
    writeFileSync(source, HEALTHY.body);
    const result = spawnSync('curl', ['-q', '--silent', '--noproxy', '*', '--output', body, '--write-out', '%{http_code}', 'file://' + source], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('000'); // file:// n’a pas de statut HTTP.
    expect(readFileSync(body, 'utf8')).toBe(HEALTHY.body);
  });

  it('accepte la préparation identité en place sans prétendre que les données sont anonymisées', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    setIdentityPreparationReceipt();
    expect(readFileSync(stamp, 'utf8')).not.toContain('anonymized=1');
    expect(runGuard().status).toBe(0);
  });

  it.each([
    ['completed', '0'], ['preparation', 'identity-preserving-data-v2'], ['database', 'tempo_prod'],
    ['host', '192.0.2.1'], ['port', '5432'], ['organization', 'other-org'], ['digest', 'invented'],
    ['at', 'invalid-date'], ['at', '0'],
  ])('refuse un reçu de préparation identité incorrect : %s', (field, value) => {
    writeFixtures(HEALTHY, CLEAN_DB);
    setIdentityPreparationReceipt(identityPreparationReceipt({ [field]: value }));
    expect(runGuard().status).toBe(1);
  });

  it('refuse les clés de reçu dupliquées ou manquantes et les permissions publiques', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    for (const contents of [
      identityPreparationReceipt() + 'completed=1\n',
      identityPreparationReceipt().replace(/^digest=.*\n/m, ''),
      identityPreparationReceipt({ unknown: '1' }),
    ]) {
      setIdentityPreparationReceipt(contents);
      expect(runGuard().status).toBe(1);
    }
    setIdentityPreparationReceipt();
    chmodSync(stamp, 0o644);
    expect(runGuard().status).toBe(1);
  });

  it.each([
    { ordinaryHashes: 1 }, { subjects: 1 }, { adminSuperAdmin: false },
  ])('le reçu de préparation ne dispense jamais des contrôles SQL globaux (%j)', (state) => {
    writeFixtures(HEALTHY, { ...CLEAN_DB, ...state });
    setIdentityPreparationReceipt();
    expect(runGuard().status).toBe(1);
  });

  it('accepte le reçu indépendant distinct sans prétendre disposer d’un manifeste hôte', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    setIdentityPreparationReceipt(identityPreparationReceipt({ preparation: 'identity-independent-credentials-v1' }));
    expect(runGuard().status).toBe(0);
  });
  it.each([
    { ordinaryHashes: 1 }, { subjects: 1 }, { adminSuperAdmin: false }, { adminOrganization: 'other-org' },
  ])('le reçu indépendant conserve toutes les gardes SQL (%j)', (state) => {
    writeFixtures(HEALTHY, { ...CLEAN_DB, ...state });
    setIdentityPreparationReceipt(identityPreparationReceipt({ preparation: 'identity-independent-credentials-v1' }));
    expect(runGuard().status).toBe(1);
  });
  it('refuse un reçu indépendant incomplet, dupliqué ou ciblant une autre base', () => {
    writeFixtures(HEALTHY, CLEAN_DB);
    const receipt = identityPreparationReceipt({ preparation: 'identity-independent-credentials-v1' });
    for (const body of [receipt.replace('database=tempo_dev', 'database=tempo_prod'), receipt + 'completed=1\n', receipt.replace(/^digest=.*\n/m, '')]) {
      setIdentityPreparationReceipt(body); expect(runGuard().status).toBe(1);
    }
  });

});
