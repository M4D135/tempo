import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');
const resources: string[] = [];
afterEach(() => { for (const dir of resources.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temporary = () => { const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tempo-menu-'))); resources.push(dir); return dir; };

// Terminal réel ; seules les opérations sélectionnées sont des adaptateurs
// factices. Aucun Docker/apt/service n'est appelé par cette suite unitaire.
// L'environnement n'entre jamais dans argv ou dans la spécification stdin.
const PTY = String.raw`
import errno,json,os,pty,select,signal,sys,time
spec=json.load(sys.stdin)
pid,fd=pty.fork()
if pid==0:
    os.execvpe(spec['cmd'][0],spec['cmd'],os.environ)
chunks=[];answers=list(spec['answers']);end=time.monotonic()+12;last=time.monotonic();status=None;timed=False
try:
    while time.monotonic()<end:
        ready,_,_=select.select([fd],[],[],0.03)
        if ready:
            try:data=os.read(fd,65536)
            except OSError as e:
                if e.errno!=errno.EIO:raise
                data=b''
            if data:chunks.append(data);last=time.monotonic()
        done,raw=os.waitpid(pid,os.WNOHANG)
        if done:
            status=os.waitstatus_to_exitcode(raw);break
        if answers and time.monotonic()-last>0.05:
            text=answers.pop(0)
            os.write(fd,(text if text in ['\x03','\x04'] else text+'\n').encode());last=time.monotonic()
    if status is None:
        timed=True
        try:os.killpg(pid,signal.SIGKILL)
        except ProcessLookupError:pass
        _,raw=os.waitpid(pid,0);status=os.waitstatus_to_exitcode(raw)
finally:
    try:os.killpg(pid,signal.SIGKILL)
    except ProcessLookupError:pass
    os.close(fd)
print(json.dumps({'code':status,'timedOut':timed,'output':b''.join(chunks).decode('utf8','replace')}))
`;

function fakeScript(file: string, label: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/usr/bin/env bash\nprintf '%s\\0' '${label}' "$@" >> "\${MENU_FAKE_LOG:?}"\nif [[ "\${MENU_FAKE_READ_STDIN:-0}" == 1 ]]; then\n  if [[ -t 0 ]]; then printf 'action-stdin=tty\\n'; else printf 'action-stdin=non-tty\\n'; fi\n  if IFS= read -r -t 2 swallowed; then printf 'action-read=consumed\\n'; else printf 'action-read=eof\\n'; fi\nfi\nif [[ "\${MENU_FAKE_HOLD:-0}" == 1 ]]; then sleep 20; fi\nexit "\${MENU_FAKE_EXIT:-0}"\n`, { mode: 0o755 });
}
function fixture() {
  const dir = temporary(); const pack = path.join(dir, 'pack'); const state = path.join(dir, "instance avec ' espace"); const log = path.join(dir, 'actions');
  mkdirSync(path.join(pack, 'deploy/linux/bin'), { recursive: true }); mkdirSync(path.join(pack, 'deploy/linux/lib'), { recursive: true });
  for (const relative of ['install-tempo.sh', 'deploy/linux/bin/tempo-menu.sh', 'deploy/linux/bin/tempo-state.mjs', 'deploy/linux/lib/common.sh', 'deploy/linux/lib/install-menu.sh']) copyFileSync(path.join(ROOT, relative), path.join(pack, relative));
  fakeScript(path.join(pack, 'deploy/linux/bin/tempo-install-wizard.sh'), 'source-wizard');
  fakeScript(path.join(pack, 'deploy/linux/bin/install-tempo.sh'), 'backend');
  const entry = path.join(pack, 'install-tempo.sh');
  return { dir, pack, state, log, entry };
}
type Fixture = ReturnType<typeof fixture>;
function existing(f: Fixture) {
  mkdirSync(f.state, { recursive: true });
  const values = {
    lanHost: '192.0.2.50', lanBind: '192.0.2.50', httpsPort: '8443', httpPort: '8080', organization: 'menu-test',
    adminEmail: 'admin@example.test', adminFirstName: 'Admin', adminLastName: 'Tempo', devAdminLogin: 'admin',
    authorityUrl: 'http://tempo-prod:3000/api/internal/identity', version: 'linux-20261026T080212Z-95edda4',
    sourceSha: 'a'.repeat(40), postgresImage: `postgres@sha256:${'b'.repeat(64)}`, caddyImage: `caddy@sha256:${'c'.repeat(64)}`,
  };
  const init = spawnSync(process.execPath, [path.join(f.pack, 'deploy/linux/bin/tempo-state.mjs'), 'init', path.join(f.state, 'instance.json'), 'a1b2c3d4e5f6071829', ...Object.entries(values).map(([key, value]) => `${key}=${value}`)], { encoding: 'utf8' });
  expect(init.status, 'initialisation réelle de la fixture publique').toBe(0);
  const tools = path.join(f.state, 'current-package/deploy/linux/bin');
  for (const [name, label] of [['tempo-install-wizard.sh', 'installed-wizard'], ['tempo-health.sh', 'health'], ['tempo-export-ca.sh', 'ca'], ['tempo-backup.sh', 'backup']]) fakeScript(path.join(tools, name), label);
  mkdirSync(path.join(f.state, 'secrets')); writeFileSync(path.join(f.state, 'secrets/initial-credentials.txt'), 'SYNTHETIC-SECRET-NEVER-PRINT');
}
function run(f: Fixture, answers: string[], args = ['--menu', '--state-dir', f.state], env: Record<string, string | undefined> = {}) {
  const child = spawnSync('python3', ['-c', PTY], {
    input: JSON.stringify({ cmd: ['bash', f.entry, ...args], answers }), encoding: 'utf8', timeout: 18_000, maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, TERM: 'dumb', MENU_FAKE_LOG: f.log, ...env },
  });
  expect(child.error, 'pilote PTY terminé').toBeUndefined(); expect(child.status).toBe(0);
  const result = JSON.parse(child.stdout) as { code: number; timedOut: boolean; output: string };
  expect(result.timedOut, 'le terminal doit se terminer sans tuer le menu').toBe(false);
  return result;
}
const actions = (f: Fixture) => existsSync(f.log) ? readFileSync(f.log, 'utf8').split('\0').filter(Boolean) : [];

describe('menu CLI Tempo — vrais terminaux, actions factices', () => {
  it('ouvre un menu lisible par défaut et quitte sans opération', () => {
    const f = fixture(); const r = run(f, ['0'], []);
    expect(r.code).toBe(0); expect(r.output).toContain('T E M P O'); expect(r.output).toContain('Votre choix');
    expect(r.output).not.toContain('\x1b['); expect(actions(f)).toEqual([]); expect(existsSync(f.state)).toBe(false);
  });
  it('refuse le menu hors terminal, tout en gardant son aide disponible', () => {
    const f = fixture(); const fail = spawnSync('bash', [f.entry, '--menu'], { encoding: 'utf8' });
    expect(fail.status).toBe(1); expect(fail.stderr).toContain('exige un terminal');
    const help = spawnSync('bash', [f.entry, '--menu', '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0); expect(help.stdout).toContain('--non-interactive'); expect(actions(f)).toEqual([]);
  });
  it('redemande un choix invalide et affiche une aide sans déclencher d’action', () => {
    const f = fixture(); const r = run(f, ['42', '6', '', '0']);
    expect(r.code).toBe(0); expect(r.output).toContain('Choix invalide'); expect(r.output).toContain('BIEN DÉMARRER'); expect(actions(f)).toEqual([]);
  });
  it('refuse les répertoires relatifs et racine, puis transmet le chemin exact sans injection', () => {
    const f = fixture(); const r = run(f, ['7', 'relative', '//', f.state, '1', '0']);
    expect(r.code).toBe(0); expect(r.output).toContain('chemin absolu'); expect(r.output).toContain('racine');
    expect(actions(f)).toEqual(['source-wizard', '--pack-root', f.pack, '--state-dir', f.state]);
  });
  it('reprend avec les outils de la version installée et revient directement au menu', () => {
    const f = fixture(); existing(f); const r = run(f, ['1', '0']);
    expect(r.code).toBe(0); expect(actions(f)).toEqual(['installed-wizard', '--pack-root', path.join(f.state, 'current-package'), '--state-dir', f.state]);
  });
  it('affiche uniquement l’URL persistée et les chemins, jamais les secrets', () => {
    const f = fixture(); existing(f); const r = run(f, ['3', '', '0']);
    expect(r.output).toContain('https://192.0.2.50:8443/login'); expect(r.output).toContain('initial-credentials.txt');
    expect(r.output).not.toContain('SYNTHETIC-SECRET-NEVER-PRINT'); expect(actions(f)).toEqual([]);
  });
  it('refuse les opérations sur état absent ou invalide avant tout sous-processus métier', () => {
    const f = fixture(); const empty = run(f, ['2', '', '0']); expect(empty.output).toContain('Aucune instance');
    mkdirSync(f.state); writeFileSync(path.join(f.state, 'instance.json'), '{"lanHost":"POISONED-STATE"}');
    const invalid = run(f, ['3', '', '0']); expect(invalid.output).toContain('État invalide'); expect(invalid.output).not.toContain('POISONED-STATE'); expect(actions(f)).toEqual([]);
  });
  it('ne confond pas annulation des exports/sauvegardes et vérification de santé', () => {
    const f = fixture(); existing(f); const r = run(f, ['4', '', '', '5', 'non', '', '2', '', '0']);
    expect(r.code).toBe(0); expect(r.output).toContain('Export annulé'); expect(r.output).toContain('Sauvegarde annulée');
    expect(actions(f)).toEqual(['health', '--state-dir', f.state]);
  });
  it.each([['santé', '2', []], ['certificat', '4', ['OUI']], ['sauvegarde', '5', ['OUI']]] as const)('ferme stdin de l’action %s tout en conservant la pause et le prochain choix', (_name, choice, confirmations) => {
    const f = fixture(); existing(f);
    const r = run(f, [choice, ...confirmations, '', '3', '', '0'], undefined, { MENU_FAKE_READ_STDIN: '1' });
    expect(r.code).toBe(0);
    expect(r.output).toContain('action-stdin=non-tty');
    expect(r.output).toContain('action-read=eof');
    expect(r.output).not.toContain('action-read=consumed');
    expect(r.output).toContain('ACCÈS À TEMPO');
    expect(r.output).toContain('https://192.0.2.50:8443/login');
    expect(actions(f).length).toBe(3);
  });
  it('exige OUI puis appelle les vrais points d’entrée d’export public et de sauvegarde privée', () => {
    const f = fixture(); existing(f); const r = run(f, ['4', 'OUI', '', '5', 'OUI', '', '0']);
    expect(r.code).toBe(0); expect(actions(f)).toEqual(['ca', '--state-dir', f.state, 'backup', '--state-dir', f.state]);
    expect(r.output).toContain('brièvement suspendus'); expect(r.output).not.toContain('SYNTHETIC-SECRET-NEVER-PRINT');
  });
  it('annonce l’échec sans relancer ni prétendre l’opération réussie', () => {
    const f = fixture(); existing(f); const r = run(f, ['2', '', '0'], undefined, { MENU_FAKE_EXIT: '7' });
    expect(r.output).toContain('a échoué (code 7)'); expect(r.output).not.toContain('Opération terminée.'); expect(actions(f)).toEqual(['health', '--state-dir', f.state]);
  });
  it.each([['EOF', '\x04', 0], ['Ctrl-C', '\x03', 130]] as const)('termine proprement sur %s sans action', (_name, key, code) => {
    const f = fixture(); expect(run(f, [key]).code).toBe(code); expect(actions(f)).toEqual([]);
  });
  it('active les couleurs seulement pour un terminal adapté, et respecte NO_COLOR', () => {
    const f = fixture(); const colored = run(f, ['0'], undefined, { TERM: 'xterm', NO_COLOR: undefined });
    expect(colored.output).toContain('\x1b[36m');
    const plain = run(f, ['0'], undefined, { TERM: 'xterm', NO_COLOR: '1' }); expect(plain.output).not.toContain('\x1b[');
    const empty = run(f, ['0'], undefined, { TERM: 'xterm', NO_COLOR: '' }); expect(empty.output).not.toContain('\x1b[');
  });
  it('signale une interruption après démarrage sans promettre une machine inchangée', () => {
    const f = fixture(); existing(f); const r = run(f, ['2', '\x03'], undefined, { MENU_FAKE_HOLD: '1' });
    expect(r.code).toBe(130); expect(r.output).toContain('Une opération avait démarré');
    expect(r.output).not.toContain('Opération terminée.'); expect(actions(f)).toEqual(['health', '--state-dir', f.state]);
  });
  it('conserve les accès directs assistant et CLI sans interaction', () => {
    const f = fixture();
    for (const arg of ['--assistant', '--non-interactive']) {
      const result = spawnSync('bash', [f.entry, arg, '--state-dir', f.state], { encoding: 'utf8', env: { ...process.env, MENU_FAKE_LOG: f.log } });
      expect(result.status).toBe(0);
    }
    expect(actions(f)).toEqual(['source-wizard', '--pack-root', f.pack, '--assistant', '--state-dir', f.state, 'backend', '--pack-root', f.pack, '--non-interactive', '--state-dir', f.state]);
  });
});
