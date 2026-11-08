#!/usr/bin/env node
// Postgres embarqué pour le développement local (pas de Docker requis).
//   node scripts/devdb.mjs start | stop | status
// Utilise les binaires de @embedded-postgres/* mais pilote le cluster avec
// pg_ctl pour obtenir un vrai démon détaché qui survit à ce script.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const DATA_DIR = path.resolve(process.cwd(), '.devdb');
let PORT = Number(process.env.DEVDB_PORT || 54330);
const USER = 'tempo';
const PASSWORD = 'tempo';
const DB = 'tempo';

// Le paquet binaire par plateforme n'expose pas son package.json (exports map)
// et vit dans le store pnpm : on le localise par balayage des deux layouts.
const platformPkg = `@embedded-postgres/${process.platform}-${process.arch}`;
function findPlatformPkg() {
  const root = process.cwd();
  const direct = path.join(root, 'node_modules', platformPkg);
  if (existsSync(direct)) return direct;
  const store = path.join(root, 'node_modules', '.pnpm');
  const prefix = platformPkg.replace('/', '+') + '@';
  for (const d of readdirSync(store)) {
    if (d.startsWith(prefix)) {
      const p = path.join(store, d, 'node_modules', platformPkg);
      if (existsSync(p)) return p;
    }
  }
  throw new Error(`devdb: paquet ${platformPkg} introuvable — lancer pnpm install`);
}
const pkgDir = findPlatformPkg();
const BIN = path.join(pkgDir, 'native', 'bin');

// Les tarballs npm ne transportent pas les symlinks : les dylibs macOS
// perdent leurs alias de version (libicuuc.77.dylib → libicuuc.77.1.dylib).
// On les recrée si besoin.
function fixDarwinDylibs() {
  if (process.platform !== 'darwin') return;
  const libDir = path.join(pkgDir, 'native', 'lib');
  if (!existsSync(libDir)) return;
  for (const f of readdirSync(libDir)) {
    const m = f.match(/^(lib.+?)\.(\d+(?:\.\d+)*)\.dylib$/);
    if (!m) continue;
    const [, base, ver] = m;
    const parts = ver.split('.');
    for (let i = 0; i < parts.length; i++) {
      const short = i === 0 ? `${base}.dylib` : `${base}.${parts.slice(0, i).join('.')}.dylib`;
      const target = path.join(libDir, short);
      if (!existsSync(target)) symlinkSync(f, target);
    }
  }
}
fixDarwinDylibs();

function run(bin, args, opts = {}) {
  return execFileSync(path.join(BIN, bin), args, { stdio: 'inherit', ...opts });
}

async function createDatabase() {
  const { default: pg } = await import('pg');
  const client = new pg.Client({
    host: '127.0.0.1', port: PORT, user: USER, password: PASSWORD, database: 'postgres',
  });
  await client.connect();
  const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [DB]);
  if (exists.rowCount === 0) {
    await client.query(`CREATE DATABASE ${DB}`);
    console.log(`devdb: base "${DB}" créée`);
  }
  await client.end();
}

const cmd = process.argv[2] || 'start';

if (cmd === 'start') {
  if (!existsSync(path.join(DATA_DIR, 'PG_VERSION'))) {
    console.log('devdb: initialisation du cluster…');
    const pwfile = path.join(os.tmpdir(), `tempo-devdb-pw-${process.pid}`);
    writeFileSync(pwfile, PASSWORD, { mode: 0o600 });
    run('initdb', ['-D', DATA_DIR, '-U', USER, '--auth=scram-sha-256', `--pwfile=${pwfile}`, '-E', 'UTF8', '--locale=C']);
    rmSync(pwfile);
  }
  const status = spawnSync(path.join(BIN, 'pg_ctl'), ['-D', DATA_DIR, 'status']);
  if (status.status !== 0) {
    run('pg_ctl', ['-D', DATA_DIR, '-l', path.join(DATA_DIR, 'devdb.log'), '-w',
      '-o', `-p ${PORT} -c listen_addresses=127.0.0.1`, 'start']);
  } else {
    const pidLines = readFileSync(path.join(DATA_DIR, 'postmaster.pid'), 'utf8').split('\n');
    const runningPort = Number(pidLines[3]);
    if (!Number.isInteger(runningPort) || runningPort < 1 || runningPort > 65535) {
      throw new Error('devdb: port actif illisible dans .devdb/postmaster.pid');
    }
    if (process.env.DEVDB_PORT && runningPort !== PORT) {
      throw new Error(
        `devdb: le cluster de ce dépôt tourne déjà sur ${runningPort}, pas ${PORT}`,
      );
    }
    PORT = runningPort;
  }
  await createDatabase();
  console.log(`devdb: PostgreSQL prêt sur 127.0.0.1:${PORT} (db ${DB}, user ${USER})`);
} else if (cmd === 'stop') {
  run('pg_ctl', ['-D', DATA_DIR, 'stop', '-m', 'fast']);
  console.log('devdb: arrêté');
} else {
  run('pg_ctl', ['-D', DATA_DIR, 'status']);
}
