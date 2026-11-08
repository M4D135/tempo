import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = process.cwd();
const artifacts = resolve(root, 'deploy/vps/backup_artifacts.py');
const offsite = resolve(root, 'deploy/vps/backup-offsite.sh');
const stamp = '20260905T010000';
let scratch: string;
let shared: string;
let remote: string;
let fakebin: string;

function python(code: string, args: string[] = []) {
  const result = spawnSync('python3', ['-c', code, ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout;
}

function archive(kind = 'normal') {
  return python(`
from pathlib import Path
import hashlib, io, sys, tarfile
directory, stamp, kind = sys.argv[1:]
base = Path(directory)
base.mkdir(parents=True, exist_ok=True)
dump = base / ('tempo_prod-' + stamp + '.dump')
dump.write_bytes(b'SYNTHETIC DATABASE ONLY')
archive = base / ('uploads-prod-' + stamp + '.tar.gz')
with tarfile.open(archive, 'w:gz') as tar:
    folder = tarfile.TarInfo('uploads-prod')
    folder.type = tarfile.DIRTYPE
    tar.addfile(folder)
    item = tarfile.TarInfo('uploads-prod/avatar.txt')
    content = b'SYNTHETIC AVATAR ONLY'
    item.size = len(content)
    if kind == 'traversal': item.name = 'uploads-prod/../../escaped'
    if kind == 'absolute': item.name = '/outside'
    if kind == 'wrong-root': item.name = 'uploads-dev/avatar.txt'
    if kind == 'symlink': item.type, item.linkname, item.size = tarfile.SYMTYPE, '/outside', 0
    if kind == 'hardlink': item.type, item.linkname, item.size = tarfile.LNKTYPE, '/outside', 0
    if kind == 'fifo': item.type, item.size = tarfile.FIFOTYPE, 0
    tar.addfile(item, io.BytesIO(content) if item.isfile() else None)
for path in (dump, archive):
    Path(str(path)+'.sha256').write_text(hashlib.sha256(path.read_bytes()).hexdigest()+'  '+str(path)+'\\n')
print(archive)
`, [join(shared, 'backups'), stamp, kind]).trim();
}

function runOffsite(extra: Record<string, string> = {}) {
  return spawnSync('bash', [offsite], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${fakebin}:${process.env.PATH}`,
      TEMPO_BACKUP_SHARED_DIR: shared,
      TEMPO_OFFSITE_ENABLED: '1',
      TEMPO_OFFSITE_HOST: 'test-private-backup',
      TEMPO_OFFSITE_DIR: remote,
      TEMPO_OFFSITE_RECIPIENT: `age1${'q'.repeat(58)}`,
      TEMPO_TEST_SSH_LOG: join(scratch, 'ssh.json'),
      ...extra,
    },
  });
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'tempo-backup-test-'));
  shared = join(scratch, 'shared');
  remote = join(scratch, 'remote');
  fakebin = join(scratch, 'bin');
  mkdirSync(shared);
  mkdirSync(fakebin);
  // macOS n'a pas flock/age par défaut. Aucune commande réseau réelle : le
  // récepteur SSH s'exécute localement dans un dossier synthétique dédié.
  writeFileSync(join(fakebin, 'flock'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  writeFileSync(join(fakebin, 'age'), `#!/usr/bin/env python3
import hashlib, os, pathlib, sys
if os.environ.get('TEMPO_TEST_AGE_FAIL'): sys.exit(1)
output = sys.argv[sys.argv.index('--output')+1]
pathlib.Path(output).write_bytes(b'AGE_TEST_OPAQUE_PAYLOAD:' + hashlib.sha256(sys.stdin.buffer.read()).digest())
`, { mode: 0o700 });
  writeFileSync(join(fakebin, 'ssh'), `#!/usr/bin/env python3
import json, os, pathlib, subprocess, sys
pathlib.Path(os.environ['TEMPO_TEST_SSH_LOG']).write_text(json.dumps(sys.argv[1:]))
if os.environ.get('TEMPO_TEST_SSH_FAIL'): sys.exit(1)
if os.environ.get('TEMPO_TEST_BAD_ACK'):
    print('invalid-ack')
    sys.exit(0)
payload = sys.stdin.buffer.read()
if os.environ.get('TEMPO_TEST_CORRUPT_TRANSFER'): payload += b'corrupted'
result = subprocess.run(['sh', '-c', sys.argv[-1]], input=payload)
sys.exit(result.returncode)
`, { mode: 0o700 });
});
afterEach(() => rmSync(scratch, { recursive: true, force: true }));

describe('contrôle et extraction isolée des uploads', () => {
  it('vérifie SHA et extrait de vrais octets dans un dossier vide, sans toucher aux uploads live', () => {
    const backup = archive();
    const live = join(shared, 'uploads-prod');
    mkdirSync(live);
    writeFileSync(join(live, 'keep.txt'), 'LIVE SENTINEL');
    const target = join(scratch, 'restore-uploads-test');
    mkdirSync(target);
    const result = spawnSync('python3', [artifacts, 'uploads', backup, 'prod', target], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ environment: 'prod', files: 1 });
    expect(readFileSync(join(target, 'uploads-prod/avatar.txt'), 'utf8')).toBe('SYNTHETIC AVATAR ONLY');
    expect(statSync(join(target, 'uploads-prod/avatar.txt')).mode & 0o777).toBe(0o600);
    expect(readdirSync(live)).toEqual(['keep.txt']);
    expect(readFileSync(join(live, 'keep.txt'), 'utf8')).toBe('LIVE SENTINEL');
  });

  it.each(['traversal', 'absolute', 'wrong-root', 'symlink', 'hardlink', 'fifo'])('refuse %s avant toute extraction', (kind) => {
    const target = join(scratch, 'restore-uploads-test');
    mkdirSync(target);
    const result = spawnSync('python3', [artifacts, 'uploads', archive(kind), 'prod', target], { encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(readdirSync(target)).toEqual([]);
  });

  it('refuse un checksum incorrect et une destination déjà remplie', () => {
    const backup = archive();
    writeFileSync(`${backup}.sha256`, `${'0'.repeat(64)}  ${backup}\n`);
    expect(spawnSync('python3', [artifacts, 'uploads', backup, 'prod']).status).not.toBe(0);
    archive();
    expect(spawnSync('python3', [artifacts, 'uploads', backup, 'prod', shared]).status).not.toBe(0);
  });
});

describe('sauvegarde chiffrée hors site facultative', () => {
  it('reste sans réseau tant que désactivée ou incomplètement configurée', () => {
    expect(runOffsite({ TEMPO_OFFSITE_ENABLED: '0' }).status).toBe(0);
    expect(existsSync(join(scratch, 'ssh.json'))).toBe(false);
    expect(runOffsite({ TEMPO_OFFSITE_DIR: '' }).status).not.toBe(0);
    expect(existsSync(join(scratch, 'ssh.json'))).toBe(false);
  });

  it.each<Record<string, string>>([
    { TEMPO_OFFSITE_HOST: 'host;touch /tmp/no' },
    { TEMPO_OFFSITE_HOST: '-oProxyCommand=no' },
    { TEMPO_OFFSITE_DIR: '/private/../elsewhere' },
    { TEMPO_OFFSITE_DIR: '/' },
    { TEMPO_OFFSITE_RECIPIENT: 'AGE-SECRET-KEY-private' },
  ])('refuse une configuration dangereuse avant tout transfert : %j', (config) => {
    expect(runOffsite(config).status).not.toBe(0);
    expect(existsSync(join(scratch, 'ssh.json'))).toBe(false);
  });

  it('publie uniquement le chiffré et enregistre le succès après contrôle distant', () => {
    archive();
    const result = runOffsite();
    expect(result.status, result.stderr).toBe(0);
    const state = JSON.parse(readFileSync(join(shared, 'backup-offsite-last-success.json'), 'utf8'));
    const payload = readFileSync(join(remote, state.filename));
    expect(payload.includes(Buffer.from('SYNTHETIC'))).toBe(false);
    expect(state.snapshot).toBe(stamp);
    expect(state.sha256).toHaveLength(64);
    expect(readFileSync(join(remote, `${state.filename}.sha256`), 'utf8')).toBe(`${state.sha256}  ${state.filename}\n`);
    expect(readdirSync(remote).sort()).toEqual([state.filename, `${state.filename}.sha256`].sort());
    expect(readdirSync(shared).some((name) => name.startsWith('backup-offsite.') && statSync(join(shared, name)).isDirectory())).toBe(false);
    const sshArgs = JSON.parse(readFileSync(join(scratch, 'ssh.json'), 'utf8'));
    expect(sshArgs).toContain('BatchMode=yes');
    expect(sshArgs).toContain('StrictHostKeyChecking=yes');
  });

  it('ne contacte pas le serveur si age échoue ou si la sauvegarde locale est corrompue', () => {
    const backup = archive();
    expect(runOffsite({ TEMPO_TEST_AGE_FAIL: '1' }).status).not.toBe(0);
    expect(existsSync(join(scratch, 'ssh.json'))).toBe(false);
    writeFileSync(backup, 'corrupt');
    expect(runOffsite().status).not.toBe(0);
    expect(existsSync(join(scratch, 'ssh.json'))).toBe(false);
  });

  it.each(['TEMPO_TEST_SSH_FAIL', 'TEMPO_TEST_BAD_ACK', 'TEMPO_TEST_CORRUPT_TRANSFER'])('ne déclare pas de succès en cas de %s', (failure) => {
    archive();
    expect(runOffsite({ [failure]: '1' }).status).not.toBe(0);
    expect(existsSync(join(shared, 'backup-offsite-last-success.json'))).toBe(false);
    if (existsSync(remote)) expect(readdirSync(remote)).toEqual([]);
  });

  it('conserve la preuve du dernier succès si une tentative suivante échoue', () => {
    archive();
    const statePath = join(shared, 'backup-offsite-last-success.json');
    const previous = '{"completedAt":"ancienne-preuve"}\n';
    writeFileSync(statePath, previous);
    expect(runOffsite({ TEMPO_TEST_SSH_FAIL: '1' }).status).not.toBe(0);
    expect(readFileSync(statePath, 'utf8')).toBe(previous);
  });

  it('refuse un instantané récent incomplet et un instantané trop ancien', () => {
    archive();
    rmSync(join(shared, 'backups', `uploads-prod-${stamp}.tar.gz`));
    expect(runOffsite().status).not.toBe(0);
    const backup = archive();
    python('import os,sys; os.utime(sys.argv[1], (1,1))', [backup]);
    expect(runOffsite().status).not.toBe(0);
    expect(existsSync(join(scratch, 'ssh.json'))).toBe(false);
  });
});
