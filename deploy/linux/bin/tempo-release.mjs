#!/usr/bin/env node
// Offline release integrity and transition checks. No database credentials,
// Docker access or network calls belong in this helper.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { destructiveStatements } from '../../../scripts/check-migrations.mjs';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const shaPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-z0-9./:-]+@sha256:[a-f0-9]{64}$/;
function requireValue(condition, message) { if (!condition) throw new Error(message); }
function safeRelative(name) {
  requireValue(typeof name === 'string' && name.length > 0 && !/[\\\x00-\x1f\x7f]/.test(name), 'Unsafe package path');
  requireValue(!path.posix.isAbsolute(name) && name.split('/').every((part) => part !== '.' && part !== '..' && part !== ''), 'Unsafe package path');
  return name;
}
function filesBelow(root) {
  const files = [];
  function visit(directory, prefix) {
    for (const name of fs.readdirSync(directory).sort()) {
      const relative = safeRelative(prefix + name);
      const full = path.join(directory, name);
      const stat = fs.lstatSync(full);
      requireValue(!stat.isSymbolicLink(), 'Package links are forbidden');
      if (stat.isDirectory()) visit(full, relative + '/');
      else { requireValue(stat.isFile(), 'Package special files are forbidden'); files.push(relative); }
    }
  }
  visit(root, '');
  return files.sort();
}
function pinnedImages(file) {
  const images = {};
  let section;
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) section = /^\[(node|postgres|caddy)\]$/.exec(line)?.[1];
    else if (section && line.startsWith('ref=')) {
      requireValue(!images[section], 'Duplicate image lock entry');
      images[section] = line.slice(4);
    }
  }
  for (const name of ['node', 'postgres', 'caddy']) requireValue(digestPattern.test(images[name] ?? ''), 'Missing or unpinned base image');
  return images;
}
export function verifyPackage(directory) {
  const root = fs.realpathSync(directory);
  const inventory = filesBelow(root);
  requireValue(inventory.includes('MANIFEST.json') && inventory.includes('SHA256SUMS.txt'), 'Package manifest or checksums missing');
  const manifest = readJson(path.join(root, 'MANIFEST.json'));
  requireValue(manifest.schemaVersion === 1 && shaPattern.test(manifest.sourceSha) && manifest.sourceSha === manifest.sourceCommit, 'Invalid package source commit');
  requireValue(/^linux-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{7}$/.test(manifest.version) && manifest.version.endsWith(manifest.sourceSha.slice(0, 7)), 'Invalid package version');
  requireValue(manifest.pack === 'deploy/linux' && manifest.installEntry === 'install-tempo.sh', 'Invalid package entry point');
  const expected = new Map();
  const lines = fs.readFileSync(path.join(root, 'SHA256SUMS.txt'), 'utf8').trimEnd().split('\n');
  for (const line of lines) {
    const match = /^([a-f0-9]{64})  \.\/(.+)$/.exec(line);
    requireValue(match, 'Malformed checksum record');
    const relative = safeRelative(match[2]);
    requireValue(relative !== 'SHA256SUMS.txt' && !expected.has(relative), 'Duplicate checksum record');
    expected.set(relative, match[1]);
  }
  const actual = inventory.filter((name) => name !== 'SHA256SUMS.txt');
  requireValue(actual.length === expected.size && actual.every((name) => expected.has(name)), 'Package contains missing or unlisted files');
  for (const name of actual) {
    requireValue(!name.split('/').some((part) => ['.git', '.next', '.devdb', 'node_modules', 'secrets'].includes(part) || part.startsWith('.env')), 'Runtime data or secret path in package');
    requireValue(!/\.(?:pem|key|p12|pfx)$/.test(name), 'Private key path in package');
    requireValue(sha256(fs.readFileSync(path.join(root, name))) === expected.get(name), 'Package checksum mismatch');
  }
  for (const required of ['install-tempo.sh', 'deploy/linux/Dockerfile', 'deploy/linux/bin/install-tempo.sh', 'deploy/linux/bin/tempo-state.mjs', 'deploy/linux/bin/tempo-release.mjs', 'deploy/linux/bin/tempo-update.sh', 'deploy/linux/bin/tempo-rollback.sh', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    requireValue(expected.has(required), 'Required package source missing');
  }
  const images = pinnedImages(path.join(root, 'deploy/linux/images.lock'));
  for (const name of Object.keys(images)) requireValue(images[name] === manifest.images?.[name], 'Manifest does not match image lock');
  return { root, manifest, checksums: Object.fromEntries(expected), checksumFile: sha256(fs.readFileSync(path.join(root, 'SHA256SUMS.txt'))) };
}
export function atomicJson(file, value) {
  const temporary = file + '.new-' + randomBytes(6).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}
export function retainPackage(directory, stateDirectory) {
  const checked = verifyPackage(directory);
  const parent = path.join(fs.realpathSync(stateDirectory), 'releases', checked.manifest.sourceSha);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const destination = path.join(parent, 'pack');
  if (fs.existsSync(destination)) {
    requireValue(verifyPackage(destination).checksumFile === checked.checksumFile, 'Retained commit has different package bytes');
    return destination;
  }
  const temporary = path.join(parent, '.pack-' + randomBytes(6).toString('hex'));
  try {
    fs.cpSync(checked.root, temporary, { recursive: true, errorOnExist: true, force: false, dereference: false });
    requireValue(verifyPackage(temporary).checksumFile === checked.checksumFile, 'Package changed while copying');
    fs.renameSync(temporary, destination);
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  return destination;
}
export function selectPackage(stateDirectory, sha) {
  requireValue(shaPattern.test(sha), 'Invalid package commit');
  const root = fs.realpathSync(stateDirectory);
  const pack = path.join(root, 'releases', sha, 'pack');
  requireValue(verifyPackage(pack).manifest.sourceSha === sha, 'Retained package source mismatch');
  const target = path.join(root, 'current-package');
  requireValue(!fs.existsSync(target) || fs.lstatSync(target).isSymbolicLink(), 'current-package must be a symbolic link');
  const temporary = path.join(root, '.current-package-' + randomBytes(6).toString('hex'));
  try { fs.symlinkSync(path.relative(root, pack), temporary); fs.renameSync(temporary, target); }
  finally { fs.rmSync(temporary, { force: true }); }
}
export function checkMigrationSnapshot(directory, snapshot, mode = 'update') {
  requireValue(['update', 'equal'].includes(mode), 'Invalid migration check mode');
  const migrationRoot = path.join(directory, 'prisma/migrations');
  const migrations = new Map();
  for (const entry of fs.readdirSync(migrationRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    requireValue(/^[a-zA-Z0-9_-]+$/.test(entry.name), 'Invalid migration directory');
    const sql = fs.readFileSync(path.join(migrationRoot, entry.name, 'migration.sql'));
    migrations.set(entry.name, { sql: sql.toString('utf8'), checksum: sha256(sql) });
  }
  requireValue(migrations.size > 0, 'Empty migration inventory');
  const result = {};
  for (const environment of ['prod', 'dev', 'staging']) {
    const rows = snapshot[environment];
    requireValue(Array.isArray(rows) && rows.length > 0, 'Missing served migration inventory');
    const applied = new Set();
    for (const row of rows) {
      if (row.rolledBack === true) continue;
      requireValue(row.finished === true, 'An unresolved database migration exists');
      requireValue(typeof row.name === 'string' && !applied.has(row.name), 'Duplicate applied migration');
      requireValue(migrations.get(row.name)?.checksum === row.checksum, 'Applied migration checksum differs or source is missing');
      applied.add(row.name);
    }
    requireValue(applied.size > 0, 'No successfully applied migration');
    const pending = [...migrations.keys()].filter((name) => !applied.has(name)).sort();
    if (mode === 'equal') requireValue(pending.length === 0, 'Code rollback requires an unchanged migration inventory');
    for (const name of pending) {
      const sql = migrations.get(name).sql;
      requireValue(!/^--\s*tempo:migration-destructive\b/m.test(sql), 'Destructive migration marker requires a separate planned deployment');
      requireValue(destructiveStatements(sql).length === 0, 'Destructive migration refused');
      // Deliberately conservative: data rewrites, dynamic SQL and type changes
      // require a separate migration plan, even when the general gate allows them.
      const statements = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ').split(';').map((s) => s.trim()).filter(Boolean);
      requireValue(statements.every((s) => /^(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TYPE)\b|ALTER\s+TABLE\s+(?:"[^"]+"|[\w.]+)\s+ADD\b)/i.test(s)), 'Migration is outside the automatic additive DDL policy');
    }
    result[environment] = { applied: applied.size, pending };
  }
  return { environments: result, schemaChanged: Object.values(result).some((row) => row.pending.length > 0) };
}
export function compatiblePackages(previousDirectory, nextDirectory) {
  const previous = verifyPackage(previousDirectory);
  const next = verifyPackage(nextDirectory);
  for (const image of ['postgres', 'caddy']) requireValue(previous.manifest.images[image] === next.manifest.images[image], 'Infrastructure image upgrade requires a separate deployment plan');
  const infrastructure = (name) => name.startsWith('deploy/linux/compose/') || name.startsWith('deploy/linux/templates/') || name === 'deploy/linux/lib/render.sh';
  const keys = new Set([...Object.keys(previous.checksums), ...Object.keys(next.checksums)].filter(infrastructure));
  for (const name of keys) requireValue(previous.checksums[name] === next.checksums[name], 'Infrastructure configuration change requires a separate deployment plan');
  return true;
}
export function rollbackPlan(journal, state) {
  requireValue(journal.schemaVersion === 1 && journal.kind === 'update' && journal.phase === 'passed', 'Only a completed verified update can be rolled back as code');
  requireValue(journal.instanceId === state.instanceId && journal.schemaChanged === false, 'Instance mismatch or schema changed: use a complete planned restoration');
  for (const key of ['sourceSha', 'image', 'imageId', 'postgresImage', 'caddyImage']) requireValue(journal.nextRelease?.[key] === state.release?.[key], 'Current release does not match the update receipt');
  requireValue(shaPattern.test(journal.previousRelease?.sourceSha) && /^sha256:[a-f0-9]{64}$/.test(journal.previousRelease?.imageId ?? ''), 'Invalid previous release');
  return journal.previousRelease;
}
function scalar(value) {
  requireValue(['string', 'number', 'boolean'].includes(typeof value), 'Requested field is not scalar');
  return String(value);
}
async function main() {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case 'verify': process.stdout.write(JSON.stringify(verifyPackage(args[0]).manifest) + '\n'); break;
    case 'get': { const manifest = verifyPackage(args[0]).manifest; process.stdout.write(scalar(args[1].split('.').reduce((v, key) => v?.[key], manifest))); break; }
    case 'retain': process.stdout.write(retainPackage(args[0], args[1])); break;
    case 'select': selectPackage(args[0], args[1]); break;
    case 'compatible': compatiblePackages(args[0], args[1]); break;
    case 'rollback-plan': atomicJson(args[2], rollbackPlan(readJson(args[0]), readJson(args[1]))); break;
    case 'migrations': process.stdout.write(JSON.stringify(checkMigrationSnapshot(args[0], readJson(args[1]), args[2] ?? 'update')) + '\n'); break;
    case 'json-get': process.stdout.write(scalar(args[1].split('.').reduce((v, key) => v?.[key], readJson(args[0])))); break;
    case 'json-extract': atomicJson(args[2], args[1].split('.').reduce((v, key) => v?.[key], readJson(args[0]))); break;
    case 'journal': { const current = fs.existsSync(args[0]) ? readJson(args[0]) : {}; atomicJson(args[0], { ...current, phase: args[1], updatedAt: new Date().toISOString() }); break; }
    default: throw new Error('Unknown release command');
  }
}
// Lancé comme programme, ou importé par un autre outil ? Node charge le module
// principal par son chemin RÉEL, alors que process.argv[1] garde le chemin tapé.
// Les deux sont comparés une fois les liens résolus : les outils installés sont
// appelés par « <état>/current-package/… », qui EST un lien symbolique, et une
// comparaison sur le chemin tapé rendait alors cet outil muet — sortie vide,
// statut 0 — donc la mise à jour, le retour arrière et la restauration
// inutilisables depuis le chemin documenté.
function invokedAsProgram() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href === import.meta.url;
  } catch {
    return false;
  }
}
if (invokedAsProgram()) {
  main().catch((error) => { console.error('Release refused: ' + error.message); process.exitCode = 1; });
}
