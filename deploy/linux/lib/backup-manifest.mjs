#!/usr/bin/env node
// Metadata and archive validation for the offline Linux backup bundle.
// Never print file contents: bundles contain credentials and private keys.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const IDENTITY_FIELDS = [
  'instanceId', 'project', 'containerPrefix', 'network', 'volumePrefix',
  'lanBind', 'lanHost', 'httpsPort', 'httpPort', 'organization',
  'adminEmail', 'adminFirstName', 'adminLastName', 'devAdminLogin', 'authorityUrl', 'schemaVersion', 'createdAt',
];
const VOLUMES = ['uploads_prod', 'uploads_dev', 'uploads_staging', 'caddy_data', 'caddy_config'];
const ENVS = ['prod', 'dev', 'staging'];
const HEX = /^[a-f0-9]{64}$/;
class BundleError extends Error {}
function fail(message) { throw new BundleError(message); }
function json(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function safeRelative(value) {
  if (typeof value !== 'string' || !value || /[\x00-\x1f\x7f\\]/.test(value) || path.posix.isAbsolute(value)) return false;
  return value.split('/').every((part) => part !== '..' && part !== '');
}
function profile(instance) { return instance.profile ?? 'standard'; }
function regular(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink()) fail('Le lot contient un fichier non régulier.');
  return st;
}
async function digest(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
function filesUnder(root, rel = '') {
  const result = [];
  for (const name of fs.readdirSync(path.join(root, rel)).sort()) {
    const child = rel ? `${rel}/${name}` : name;
    const st = fs.lstatSync(path.join(root, child));
    if (st.isSymbolicLink()) fail('Lien symbolique interdit dans un lot de sauvegarde.');
    if (st.isDirectory()) result.push(...filesUnder(root, child));
    else if (st.isFile()) result.push(child);
    else fail('Objet spécial interdit dans un lot de sauvegarde.');
  }
  return result;
}
function readManifest(root) {
  regular(path.join(root, 'manifest.json'));
  const m = json(path.join(root, 'manifest.json'));
  if (m.schemaVersion !== 1 || m.status !== 'complete' || !m.instance?.instanceId || !m.files || !Array.isArray(m.runningServices)) {
    fail('Manifeste de sauvegarde incomplet ou non reconnu.');
  }
  if (m.runningServices.some((s) => !['tempo-prod', 'tempo-dev', 'tempo-staging', 'proxy'].includes(s)) || new Set(m.runningServices).size !== m.runningServices.length) fail('État des services invalide.');
  for (const key of ['app', 'postgres', 'proxy']) if (!/^sha256:[a-f0-9]{64}$/.test(m.imageIds?.[key] ?? '')) fail('Empreinte d’image invalide.');
  return m;
}
function requiredFiles() {
  return [
    'config/instance.json', 'config/compose.env', 'config/secrets/env.secrets',
    'config/secrets/env.postgres', 'config/secrets/env.prod', 'config/secrets/env.dev',
    'config/secrets/env.staging', 'config/secrets/env.proxy', 'config/caddy/Caddyfile',
    ...ENVS.flatMap((e) => [`databases/${e}.dump`, `databases/${e}.fingerprints.tsv`, `databases/${e}.migrations.tsv`]),
    ...VOLUMES.map((v) => `volumes/${v}.tar.gz`),
  ];
}
async function seal(root, metadataFile) {
  const metadata = json(metadataFile);
  const instance = json(path.join(root, 'config/instance.json'));
  const inventory = {};
  for (const rel of filesUnder(root)) {
    if (rel === 'manifest.json' || rel === 'SHA256SUMS.txt') continue;
    if (!safeRelative(rel)) fail('Nom de fichier refusé dans le lot.');
    const file = path.join(root, rel); const st = regular(file);
    inventory[rel] = { sha256: await digest(file), bytes: st.size };
  }
  for (const rel of requiredFiles()) {
    if (!inventory[rel] || inventory[rel].bytes === 0) fail(`Pièce obligatoire absente ou vide : ${rel}.`);
  }
  if (!Array.isArray(metadata.runningServices) || metadata.runningServices.some((s) => !['tempo-prod', 'tempo-dev', 'tempo-staging', 'proxy'].includes(s))) {
    fail('État des services non reconnu.');
  }
  for (const key of ['app', 'postgres', 'proxy']) {
    if (!/^sha256:[a-f0-9]{64}$/.test(metadata.imageIds?.[key] ?? '')) fail('Empreinte d’image absente du lot.');
  }
  const manifest = { schemaVersion: 1, status: 'complete', createdAt: new Date().toISOString(), instance, imageIds: metadata.imageIds, runningServices: metadata.runningServices, files: inventory };
  fs.writeFileSync(path.join(root, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  const checksums = Object.entries(inventory).map(([name, value]) => `${value.sha256}  ${name}`);
  checksums.push(`${await digest(path.join(root, 'manifest.json'))}  manifest.json`);
  fs.writeFileSync(path.join(root, 'SHA256SUMS.txt'), `${checksums.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
}
async function verify(root, stateFile) {
  const m = readManifest(root); const current = json(stateFile);
  for (const field of IDENTITY_FIELDS) {
    if (m.instance[field] !== current[field]) fail(`Lot d’une autre instance : ${field}.`);
  }
  if (profile(m.instance) !== profile(current)) fail('Profil d’instance différent.');
  // The release deliberately need not equal today's release: a pre-update
  // backup must still be usable after a successful or failed update.
  const actual = filesUnder(root).filter((f) => !['manifest.json', 'SHA256SUMS.txt'].includes(f));
  if (JSON.stringify(actual.sort()) !== JSON.stringify(Object.keys(m.files).sort())) fail('Inventaire du lot modifié.');
  for (const [rel, expected] of Object.entries(m.files)) {
    if (!safeRelative(rel) || !HEX.test(expected.sha256) || !Number.isSafeInteger(expected.bytes)) fail('Inventaire du lot invalide.');
    const file = path.join(root, rel); const st = regular(file);
    if (st.size !== expected.bytes || await digest(file) !== expected.sha256) fail(`Pièce du lot altérée : ${rel}.`);
  }
  for (const rel of requiredFiles()) if (!m.files[rel] || m.files[rel].bytes === 0) fail(`Pièce obligatoire manquante : ${rel}.`);
  const stored = json(path.join(root, 'config/instance.json'));
  if (JSON.stringify(stored) !== JSON.stringify(m.instance)) fail('État sauvegardé différent du manifeste.');
  const checksumLines = fs.readFileSync(path.join(root, 'SHA256SUMS.txt'), 'utf8').trim().split('\n');
  const expectedLines = Object.entries(m.files).map(([name, value]) => `${value.sha256}  ${name}`);
  expectedLines.push(`${await digest(path.join(root, 'manifest.json'))}  manifest.json`);
  if (JSON.stringify(checksumLines.sort()) !== JSON.stringify(expectedLines.sort())) fail('Liste des empreintes du lot altérée.');
  return m;
}

// Validate tar headers before extracting into a private named volume. Only
// regular files/directories are accepted: no symlink, hardlink, device or FIFO.
// This parser streams file contents; a multi-GB upload is never buffered.
async function validateTar(file) {
  let buffer = Buffer.alloc(0); let skip = 0; let metadataBytes = 0; let metadata = [];
  let metadataType = ''; let pendingName = ''; let entries = 0; let ended = false;
  const text = (b) => b.toString('utf8').replace(/\0.*$/s, '');
  const validName = (name) => {
    const clean = name.replace(/^\.\//, '').replace(/\/$/, '');
    if (clean === '.' || clean === '') return;
    if (!safeRelative(clean)) fail('Chemin d’archive hors volume refusé.');
  };
  const parseMetadata = () => {
    const raw = Buffer.concat(metadata); const body = raw.toString('utf8');
    if (metadataType === 'L') pendingName = body.replace(/\0.*$/s, '');
    else {
      // PAX lengths are bytes, including for a non-ASCII uploaded filename.
      let cursor = 0;
      while (cursor < raw.length) {
        const split = raw.indexOf(32, cursor); const size = Number(raw.subarray(cursor, split).toString());
        if (split < 0 || !Number.isSafeInteger(size) || size <= split - cursor + 1 || cursor + size > raw.length) fail('Métadonnées tar invalides.');
        const record = raw.subarray(split + 1, cursor + size - 1).toString('utf8');
        const eq = record.indexOf('='); const key = record.slice(0, eq); const value = record.slice(eq + 1);
        if (key === 'path') pendingName = value;
        if (key === 'linkpath' || key.startsWith('GNU.sparse.')) fail('Lien ou fichier sparse non pris en charge.');
        cursor += size;
      }
    }
    metadata = []; metadataType = '';
  };
  for await (const chunk of fs.createReadStream(file).pipe(zlib.createGunzip())) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length) {
      if (skip > 0) {
        const amount = Math.min(skip, buffer.length);
        if (metadataBytes > 0) { const take = Math.min(metadataBytes, amount); metadata.push(buffer.subarray(0, take)); metadataBytes -= take; }
        buffer = buffer.subarray(amount); skip -= amount;
        if (skip === 0 && metadataType) parseMetadata();
        continue;
      }
      if (buffer.length < 512) break;
      const header = buffer.subarray(0, 512); buffer = buffer.subarray(512);
      if (header.every((v) => v === 0)) { ended = true; continue; }
      if (ended) fail('Contenu après la fin de l’archive.');
      const recordedChecksum = Number.parseInt(text(header.subarray(148, 156)).trim(), 8);
      const calculatedChecksum = header.reduce((sum, value, index) => sum + (index >= 148 && index < 156 ? 32 : value), 0);
      if (recordedChecksum !== calculatedChecksum) fail('En-tête tar corrompu.');
      const sizeRaw = text(header.subarray(124, 136)).trim();
      if (!/^[0-7]+$/.test(sizeRaw)) fail('Taille tar non reconnue.');
      const size = Number.parseInt(sizeRaw, 8);
      if (!Number.isSafeInteger(size) || size < 0) fail('Taille tar invalide.');
      const type = String.fromCharCode(header[156] || 48);
      const name = pendingName || [text(header.subarray(345, 500)), text(header.subarray(0, 100))].filter(Boolean).join('/');
      pendingName = '';
      if (type === 'x' || type === 'L') {
        if (size === 0 || size > 65536) fail('Taille des métadonnées tar refusée.');
        metadataBytes = size; metadataType = type;
      } else {
        if (!['0', '5'].includes(type)) fail('Objet non régulier interdit dans l’archive.');
        validName(name); entries += 1;
      }
      skip = Math.ceil(size / 512) * 512;
    }
  }
  if (skip !== 0 || buffer.length !== 0 || !ended || entries === 0) fail('Archive tronquée ou vide.');
}
async function main() {
  const [command, root, arg] = process.argv.slice(2);
  if (command === 'seal') await seal(root, arg);
  else if (command === 'verify') { await verify(root, arg); console.log('Lot complet et empreintes vérifiés.'); }
  else if (command === 'validate-tar') { await validateTar(root); }
  else if (command === 'get') {
    const m = readManifest(root); let value = m;
    for (const field of arg.split('.')) value = value?.[field];
    if (value === undefined) fail('Champ de manifeste absent.');
    process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
  } else fail('Commande de manifeste inconnue.');
}
main().catch((error) => { console.error(`Sauvegarde : ${error instanceof BundleError ? error.message : 'lecture ou validation impossible.'}`); process.exitCode = 1; });
