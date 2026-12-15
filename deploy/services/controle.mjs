import { createRequire } from 'node:module';
// Lancé depuis /app, avant le processus demandé. Aucun accès aux secrets du DBA.
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
const app = createRequire(process.cwd() + '/package.json');
const { Client } = app('pg');
const env = process.env;
const mode = process.argv[2];
const migration = mode === 'migration';
const cible = env.TEMPO_ENV;
const base = 'tempo_' + cible;
const operateur = 'tempo_operator_' + cible;
const url = migration ? env.TEMPO_OPERATOR_URL : env.DATABASE_URL;
let etape = 'paramètres de connexion';
function exiger(ok, message) {
  if (!ok) {
    etape = message;
    throw new Error();
  }
}
async function verifier() {
  exiger(['dev','staging','prod'].includes(cible), 'TEMPO_ENV inconnu');
  exiger(['migration','initialisation','web','taches'].includes(mode), 'mode inconnu');
  exiger(url, migration ? 'TEMPO_OPERATOR_URL absent' : 'DATABASE_URL absente');
  const adresse = new URL(url);
  exiger(['postgres:', 'postgresql:'].includes(adresse.protocol) && adresse.hostname &&
         adresse.pathname === '/' + base && adresse.username === (migration ? operateur : base) &&
         !adresse.hash && [...adresse.searchParams.keys()].every(k =>
           ['sslmode','sslrootcert','sslcert','sslaccept','connect_timeout','connection_limit','pool_timeout','socket_timeout'].includes(k)
           || (k === 'host' && adresse.hostname === 'localhost' && adresse.searchParams.getAll(k).length === 1 &&
               adresse.searchParams.get(k).startsWith('/'))),
         'URL refusée, vérifier le rôle, la base et les options');
  if (mode === 'web' || mode === 'taches') {
    etape = 'APP_BASE_URL';
    const origine = new URL(env.APP_BASE_URL);
    exiger(origine.protocol === 'https:' && origine.origin === env.APP_BASE_URL &&
            !origine.hostname.endsWith('.invalid'), 'origine HTTPS incorrecte');
    const cles = ['SSO_SECRET_KEY','NEXT_SERVER_ACTIONS_ENCRYPTION_KEY','MAIL_ACTION_SECRET'];
    for (const nom of cles) {
      const brut = env[nom] || '';
      const octets = Buffer.from(brut,'base64');
      exiger(octets.length === 32 && octets.toString('base64') === brut, nom + ' doit encoder 32 octets en base64');
    }
    exiger(new Set(cles.map(n => env[n])).size === 3, 'les trois clés doivent être distinctes');
  }
  if (mode === 'web') {
    etape = 'écriture sur le volume des téléversements';
    const fichier = env.UPLOADS_DIR + '/.tempo-' + randomUUID();
    writeFileSync(fichier,'',{flag:'wx',mode:0o600});
    unlinkSync(fichier);
  }
  if (mode === 'initialisation') {
    exiger(/^[a-f0-9]{64}$/.test(env.TEMPO_FIRST_RUN_CODE_HASH || ''), 'empreinte de première installation invalide');
  }
  etape = 'connexion PostgreSQL';
  const client = new Client({connectionString:url, connectionTimeoutMillis:10000});
  await client.connect();
  try {
    etape = 'contrôle de la base et des droits';
    const {rows:[r]} = await client.query(`
      SELECT current_database() db, current_user acteur,
        rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls excessif,
        has_database_privilege(current_database(),'CREATE') creation,
        has_schema_privilege('public','CREATE') ddl,
        pg_has_role(current_user, d.datdba, 'MEMBER') proprietaire
      FROM pg_roles CROSS JOIN pg_database d
      WHERE rolname=current_user AND d.datname=current_database()`);
    exiger(r.db === base && !r.excessif && r.acteur === (migration ? operateur : base) &&
      r.proprietaire === migration && r.ddl === migration && r.creation === migration,
      'rôle, privilèges ou base incompatibles avec ' + mode);
    if (migration) {
      etape = 'vérification du rôle applicatif';
      const role = await client.query(`SELECT 1 FROM pg_roles WHERE rolname=$1 AND rolcanlogin AND NOT
        (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls OR pg_has_role(oid,current_user,'MEMBER'))`, [base]);
      exiger(role.rowCount === 1,'rôle applicatif absent ou trop privilégié');
      etape = 'migration Prisma (examiner _prisma_migrations avec le DBA)';
      // Appel du CLI inclus dans l’image, sans résolution de dépendances au démarrage.
      try {
        execFileSync(process.execPath, ['node_modules/prisma/build/index.js','migrate','deploy'], {
          env: {...env, DATABASE_URL:url}, stdio:'pipe', timeout:1500000
        });
      } catch (e) {
        const code = String(e.stderr || '').match(/\bP[0-9]{4}\b/);
        if (code) etape += ' | ' + code[0];
        throw e;
      }
      etape = 'attribution des droits d’exécution';
      const sql = readFileSync('deploy/linux/sql/runtime-grants.sql','utf8')
        .replace(/^\s*--.*$/gm,'').replace(/^\\set ON_ERROR_STOP on$/m,'')
        .replaceAll(':"operator_role"',operateur).replaceAll(':"runtime_role"',base);
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('REVOKE ALL ON TABLE public._prisma_migrations FROM ' + base);
      await client.query('COMMIT');
    } else {
      etape = 'contrôle du schéma et des droits applicatifs';
      const etat = await client.query(`SELECT "completedAt" FROM public."FirstRunSetup" LIMIT 1`);
      if (mode === 'taches') {
        exiger(cible === 'prod' && etat.rows[0]?.completedAt,'tâches réservées à une production initialisée');
      }
    }
  } finally { await client.end(); }
  console.info('Tempo | ' + mode + ' | ' + base + ' | OK');
}
verifier().catch(() => {
  console.error('Tempo | arrêt lors du contrôle suivant : ' + etape);
  process.exitCode = 1;
});
