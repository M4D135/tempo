import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repository = process.cwd();
const templatePath = 'deploy/linux/launcher/tempo-installer.sh.in';
const builderPath = 'scripts/build-linux-installer.sh';
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
let workspace: string;
let fixture: string;
let archive: string;
let installer: string;
let commit: string;
let version: string;
let sequence = 0;
const fakeEntry = `#!/usr/bin/env bash
set -eu
if [ -n "\${TEMPO_LAUNCHER_CAPTURE:-}" ]; then
  printf '%s\\n' "$@" > "$TEMPO_LAUNCHER_CAPTURE"
fi
if [ "\${TEMPO_LAUNCHER_PROMPT:-0}" = 1 ]; then
  printf 'Choix : '
  read -r answer
  printf '%s\\n' "$answer" > "$TEMPO_LAUNCHER_CAPTURE"
fi
if [ "\${TEMPO_LAUNCHER_LINGER:-0}" = 1 ]; then
  sleep 120 &
  printf '%s\\n' "$!" > "$TEMPO_LAUNCHER_CHILD_PID"
  wait
fi
exit "\${TEMPO_LAUNCHER_EXIT:-0}"
`;
function write(root: string, relative: string, contents: string) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}
function git(...args: string[]) {
  return execFileSync('git', ['-C', fixture, ...args], { encoding: 'utf8', env: {
    ...process.env, GIT_AUTHOR_DATE: '2026-01-02T03:04:05Z', GIT_COMMITTER_DATE: '2026-01-02T03:04:05Z',
  } }).trim();
}
function build(file = archive, out = path.join(workspace, 'output')) {
  return spawnSync('bash', [path.join(fixture, builderPath), file], { encoding: 'utf8', env: { ...process.env, OUT_DIR: out } });
}
function temporaryParent() {
  const root = path.join(workspace, `private tmp ${++sequence}`);
  fs.mkdirSync(root);
  return root;
}
function run(args: string[], script = installer, extraEnv: Partial<NodeJS.ProcessEnv> = {}) {
  const temp = temporaryParent();
  const result = spawnSync('bash', [script, ...args], {
    encoding: 'utf8', env: { ...process.env, ...extraEnv, TMPDIR: temp }, timeout: 20_000,
  });
  expect(fs.readdirSync(temp), 'le dossier temporaire du lanceur doit être vidé').toEqual([]);
  return result;
}
function render(payload: Buffer, digest = hash(payload)) {
  const target = path.join(workspace, `synthetic bundle ${++sequence}.sh`);
  const base64 = payload.toString('base64').match(/.{1,76}/g)!.join('\n');
  const text = fs.readFileSync(path.join(repository, templatePath), 'utf8')
    .replaceAll('@TEMPO_BUNDLE_VERSION@', version)
    .replaceAll('@TEMPO_SOURCE_COMMIT@', commit)
    .replaceAll('@TEMPO_PAYLOAD_SHA256@', digest)
    .replaceAll('@TEMPO_PAYLOAD_BASE64@', base64);
  fs.writeFileSync(target, text, { mode: 0o755 });
  return target;
}
function malformedArchive(kind: string) {
  const generated = spawnSync('python3', ['-c', `
import io, sys, tarfile
kind=sys.argv[1]
buf=io.BytesIO()
with tarfile.open(fileobj=buf, mode='w:gz') as target:
    name={'parent':'tempo/../escape','absolute':'/tmp/tempo-test-escape','space':'tempo/file name','newline':'tempo/file\\nname'}.get(kind,'tempo/unsafe')
    entry=tarfile.TarInfo(name); entry.mode=0o644
    if kind in ('symlink','hardlink'):
        entry.type=tarfile.SYMTYPE if kind=='symlink' else tarfile.LNKTYPE;entry.linkname='/tmp/outside'
    elif kind=='fifo':entry.type=tarfile.FIFOTYPE
    else:entry.size=1
    target.addfile(entry,io.BytesIO(b'x') if entry.isfile() else None)
    if kind=='duplicate':target.addfile(entry,io.BytesIO(b'x'))
sys.stdout.buffer.write(buf.getvalue())
`, kind], { encoding: null });
  expect(generated.status).toBe(0);
  return generated.stdout;
}

beforeAll(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'tempo-single-file-unit-'));
  fixture = path.join(workspace, 'source');
  fs.mkdirSync(fixture);
  for (const name of [builderPath, templatePath, 'scripts/build-linux-package.sh', 'deploy/linux/images.lock']) {
    write(fixture, name, fs.readFileSync(path.join(repository, name), 'utf8'));
  }
  write(fixture, 'install-tempo.sh', fakeEntry);
  for (const name of ['install-tempo.sh', 'tempo-menu.sh', 'tempo-state.mjs', 'tempo-release.mjs', 'tempo-update.sh', 'tempo-rollback.sh', 'tempo-backup.sh', 'tempo-restore.sh']) {
    write(fixture, 'deploy/linux/bin/' + name, '# synthetic test fixture\n');
  }
  write(fixture, 'deploy/linux/Dockerfile', 'FROM scratch\n');
  write(fixture, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
  write(fixture, 'pnpm-workspace.yaml', 'packages: []\n');
  write(fixture, 'src/app/(app)/[id]/example.ts', 'export const fixture = true;\n');
  git('init', '--quiet'); git('config', 'user.name', 'Single file test'); git('config', 'user.email', 'test@example.invalid');
  git('add', '.'); git('commit', '--quiet', '-m', 'Create exact single-file fixture');
  commit = git('rev-parse', 'HEAD'); version = 'linux-20260102T030405Z-' + commit.slice(0, 7);
  const out = path.join(workspace, 'archives');
  const result = spawnSync('bash', [path.join(fixture, 'scripts/build-linux-package.sh'), commit], {
    encoding: 'utf8', env: { ...process.env, OUT_DIR: out },
  });
  expect(result.status, result.stderr).toBe(0);
  archive = path.join(out, 'tempo-' + version + '.tar.gz');
  const built = build(); expect(built.status, built.stderr).toBe(0);
  installer = path.join(workspace, 'output', 'tempo-installer-' + version + '.sh');
}, 30_000);
afterAll(() => { if (workspace) fs.rmSync(workspace, { recursive: true, force: true }); });

describe('fichier unique : source exacte et reproductibilité', () => {
  it('produit le même fichier sans utiliser le modèle sale du checkout et reste un script Bash valide', () => {
    write(fixture, templatePath, '# dirty template must never ship\n');
    const out = path.join(workspace, 'second output');
    const result = build(archive, out); expect(result.status, result.stderr).toBe(0);
    const second = path.join(out, path.basename(installer));
    expect(hash(fs.readFileSync(second))).toBe(hash(fs.readFileSync(installer)));
    expect(fs.readFileSync(second + '.sha256', 'utf8')).toBe(hash(fs.readFileSync(second)) + '  ' + path.basename(second) + '\n');
    expect(fs.statSync(second).mode & 0o777).toBe(0o755);
    expect(spawnSync('bash', ['-n', second]).status).toBe(0);
  });
  it('refuse une empreinte externe différente et préserve un installateur existant différent', () => {
    const out = path.join(workspace, 'already exists'); fs.mkdirSync(out);
    const target = path.join(out, path.basename(installer));fs.writeFileSync(target, 'previous artifact');
    expect(build(archive, out).status).not.toBe(0);expect(fs.readFileSync(target, 'utf8')).toBe('previous artifact');
    const altered = path.join(workspace, path.basename(archive));fs.copyFileSync(archive, altered);
    fs.writeFileSync(altered + '.sha256', '0'.repeat(64) + '  ' + path.basename(altered) + '\n');
    expect(build(altered).status).not.toBe(0);
  });
  it('affiche version et empreinte sans extraction, et vérifie le payload sans installer', () => {
    const info = run(['--bundle-info']);expect(info.status).toBe(0);expect(info.stdout).toContain(commit);expect(info.stdout).toContain(hash(fs.readFileSync(archive)));
    const verify = run(['--verify-bundle']);expect(verify.status, verify.stderr).toBe(0);expect(verify.stdout).toContain('aucune installation exécutée');
  });
  it('neutralise les options tar héritées avant même de lire les membres', () => {
    const sentinel = path.join(workspace, 'tar-hook-ran');
    const result = run(['--verify-bundle'], installer, { TAR_OPTIONS: `--checkpoint=1 --checkpoint-action=exec=touch ${sentinel}`, GZIP: '--invalid-option' });
    expect(result.status, result.stderr).toBe(0);expect(fs.existsSync(sentinel)).toBe(false);
  });
  it('rejette un payload corrompu avant toute extraction', () => {
    const broken = render(Buffer.from('wrong payload'), hash(fs.readFileSync(archive)));
    const result = run(['--verify-bundle'], broken);expect(result.status).not.toBe(0);expect(result.stderr).toContain('corrompue');
  });
  it.each(['parent', 'absolute', 'space', 'newline', 'symlink', 'hardlink', 'fifo', 'duplicate'])('refuse %s avant extraction, même avec un hash embarqué concordant', (kind) => {
    const result = run(['--verify-bundle'], render(malformedArchive(kind)));
    expect(result.status).not.toBe(0);expect(result.stderr).toMatch(/archive|Chemin|Lien|Entrée/);
  });
});

describe.skipIf(process.platform !== 'linux')('lanceur Linux : vrai setsid, transmission et nettoyage', () => {
  it('ouvre le menu par défaut et transmet exactement les options contenant des espaces ou métacaractères', () => {
    const capture = path.join(workspace, 'arguments');
    let result = run([], installer, { TEMPO_LAUNCHER_CAPTURE: capture });
    expect(result.status, result.stderr).toBe(0);expect(fs.readFileSync(capture, 'utf8')).toBe('--menu\n');
    const args = ['--assistant', '--state-dir', path.join(workspace, 'state $(never-executed) ; test')];
    result = run(args, installer, { TEMPO_LAUNCHER_CAPTURE: capture });
    expect(result.status, result.stderr).toBe(0);expect(fs.readFileSync(capture, 'utf8')).toBe(args.join('\n') + '\n');
    result = run(['--non-interactive', '--help'], installer, { TEMPO_LAUNCHER_CAPTURE: capture });
    expect(result.status, result.stderr).toBe(0);expect(fs.readFileSync(capture, 'utf8')).toBe('--non-interactive\n--help\n');
  });
  it('conserve la saisie du vrai terminal à travers la session privée', () => {
    const temp = temporaryParent();const capture = path.join(workspace, 'pty-answer');
    const result = spawnSync('python3', ['-c', `
import errno,json,os,pty,select,signal,subprocess,sys,time
spec=json.load(sys.stdin);master,slave=pty.openpty();child=None;output=b'';answered=False
try:
    child=subprocess.Popen(spec['cmd'],stdin=slave,stdout=slave,stderr=slave,start_new_session=True)
    os.close(slave);slave=-1;deadline=time.monotonic()+10
    while time.monotonic()<deadline:
        readable,_,_=select.select([master],[],[],0.05)
        if readable:
            try:data=os.read(master,65536)
            except OSError as error:
                if error.errno==errno.EIO:break
                raise
            if not data:break
            output+=data
            if b'Choix : ' in output and not answered:
                os.write(master,b'choix-synthetique\\n');answered=True
        if child.poll() is not None and not readable:break
    code=child.wait(timeout=2)
    print(json.dumps({'code':code,'answered':answered,'output':output.decode(errors='replace')}))
finally:
    if child is not None and child.poll() is None:
        os.killpg(child.pid,signal.SIGTERM)
        try:child.wait(timeout=7)
        except subprocess.TimeoutExpired:os.killpg(child.pid,signal.SIGKILL);child.wait()
    if slave>=0:os.close(slave)
    os.close(master)
`], { input: JSON.stringify({ cmd: ['bash', installer, '--menu'] }), encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, TMPDIR: temp, TEMPO_LAUNCHER_PROMPT: '1', TEMPO_LAUNCHER_CAPTURE: capture } });
    expect(result.status, result.stderr).toBe(0);expect(JSON.parse(result.stdout)).toMatchObject({ code: 0, answered: true });
    expect(fs.readFileSync(capture, 'utf8')).toBe('choix-synthetique\n');expect(fs.readdirSync(temp)).toEqual([]);
  });
  it('conserve le vrai code de sortie et affiche une reprise vers le fichier original existant', () => {
    const result = run(['--assistant'], installer, { TEMPO_LAUNCHER_EXIT: '23' });
    expect(result.status).toBe(23);expect(result.stdout).toContain(installer);expect(result.stdout).not.toMatch(/private tmp .*\/tempo\/install-tempo/);
    expect(fs.existsSync(installer)).toBe(true);
  });
  it.each(['SIGINT', 'SIGTERM'] as const)('nettoie le groupe et le payload sur %s, sans processus enfant orphelin', async (signal) => {
    const temp = temporaryParent(); const pidFile = path.join(workspace, `descendant-${sequence}.pid`);
    const process = spawn('bash', [installer, '--menu'], { env: { ...globalThis.process.env, TMPDIR: temp,
      TEMPO_LAUNCHER_LINGER: '1', TEMPO_LAUNCHER_CHILD_PID: pidFile }, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = ''; process.stdout.on('data', chunk => { output += chunk.toString(); });process.stderr.on('data', chunk => { output += chunk.toString(); });
    const closed = new Promise<number | null>(resolve => process.once('close', resolve));
    try {
      for (let attempt = 0; attempt < 100 && !fs.existsSync(pidFile); attempt++) await new Promise(resolve => setTimeout(resolve, 20));
      expect(fs.existsSync(pidFile), output).toBe(true);
      const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());expect(childPid).toBeGreaterThan(1);
      process.kill(signal);
      expect(await closed).toBe(signal === 'SIGINT' ? 130 : 143);
      const stat = spawnSync('ps', ['-o', 'stat=', '-p', String(childPid)], { encoding: 'utf8' });
      expect(stat.stdout.trim() === '' || stat.stdout.trim().startsWith('Z'), 'aucun enfant exécutable restant').toBe(true);
      expect(fs.readdirSync(temp)).toEqual([]);expect(output).toContain(installer);
    } finally { if (process.exitCode === null) process.kill('SIGKILL'); }
  }, 15_000);
});
