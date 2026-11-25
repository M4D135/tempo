import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Assistant d'installation Tempo : ces tests exercent le VRAI comportement
// shell et terminal de deploy/linux/bin/tempo-install-wizard.sh et de
// deploy/linux/lib/install-wizard.sh — questions, entrées invalides redemandées,
// retour/correction, annulation, EOF, Ctrl-C avant ET après le lancement de
// l'installateur, arguments réellement transmis.
//
// L'installateur appelé pendant les parcours interactifs est un installateur
// FACTICE (voir fakePack) : il n'installe rien et enregistre les arguments reçus.
// Ces tests prouvent donc ce que l'assistant DEMANDE et TRANSMET, jamais qu'une
// installation réelle réussit — le vrai cycle archive/installation est conduit
// par root sur une Linux autorisée (harnais d'intégration, opt-in).

const ROOT = path.resolve(__dirname, '..', '..');
const PACK = path.join(ROOT, 'deploy', 'linux');
const WIZARD = path.join(PACK, 'bin', 'tempo-install-wizard.sh');
const PACK_ENTRY = path.join(ROOT, 'install-tempo.sh');
const STATE_VALIDATOR = path.join(PACK, 'bin', 'tempo-state.mjs');

type PtyResult = { exit: number | null; output: string; timedOut: boolean; pending: number; pgid: number | null; groupClean: boolean };
type FakePack = { dir: string; log: string; fakeBin: string; wizard: string; installer: string };

// ── Nettoyage centralisé : toute ressource créée est retirée, même si le
// test ou le PTY échoue en cours de route.
const createdResources: string[] = [];
function track(resource: string): string {
  createdResources.push(resource);
  return resource;
}
afterEach(() => {
  while (createdResources.length > 0) {
    const resource = createdResources.pop();
    if (resource) rmSync(resource, { recursive: true, force: true });
  }
});

// ── Harnais PTY : python3 stdlib uniquement, reproductible hors réseau ───────
// Le terminal est réel (pty.fork) : l'assistant ne peut pas distinguer ce
// parcours d'un clavier humain, et son garde-fou « pas de terminal » reste
// donc exercé séparément, sans PTY.
//
// Deux règles de ce pilote sont des corrections, pas des détails :
//  • EOF, fin normale, signal et vrai délai dépassé sont quatre issues
//    distinctes. La fermeture du terminal n'est JAMAIS traitée comme un délai :
//    le statut réel est attendu par waitpid, et un SIGKILL n'est envoyé que si
//    la date limite est réellement atteinte — sur le seul groupe possédé.
//  • L'environnement de l'enfant passe par l'option env de spawnSync, jamais
//    par argv ni par la spécification : la spec stdin ne contient que la
//    commande, les réponses publiques et les minuteries.
const PTY_DRIVER = String.raw`
import json, os, pty, select, signal, sys, time

def emit(exit_code, chunks, timed_out, pending=-1, group_clean=True):
    print(json.dumps({
        "exit": exit_code,
        "output": b"".join(chunks).decode("utf-8", "replace"),
        "timedOut": timed_out,
        "pending": pending,
        "pgid": globals().get("pid"),
        "groupClean": group_clean,
    }))
    sys.stdout.flush()
    raise SystemExit(0)

class Watchdog(Exception):
    pass

def on_alarm(signum, frame):
    raise Watchdog()

# Filet de sécurité : aucune attente de ce pilote ne peut devenir éternelle.
signal.signal(signal.SIGALRM, on_alarm)

try:
    spec = json.loads(sys.stdin.read())
except Watchdog:
    emit(None, [], True)

cmd = spec["cmd"]
inputs = list(spec.get("inputs", []))
timeout = float(spec.get("timeout", 30))
quiet = float(spec.get("quiet", 0.15))
signal.setitimer(signal.ITIMER_REAL, timeout + 5)

pid, fd = pty.fork()
if pid == 0:
    try:
        os.execvpe(cmd[0], cmd, os.environ)
    except Exception:
        pass
    os._exit(127)

chunks = []
deadline = time.time() + timeout
last_activity = time.time()
exit_code = None
timed_out = False

def drain():
    global last_activity
    try:
        data = os.read(fd, 65536)
    except OSError:
        return None
    if not data:
        return None
    chunks.append(data)
    last_activity = time.time()
    return data

def status_of(st):
    if os.WIFSIGNALED(st):
        return -os.WTERMSIG(st)
    if os.WIFEXITED(st):
        return os.WEXITSTATUS(st)
    return -1

def reap(blocking_deadline):
    # waitpid est toujours non bloquant : un statut qui ne vient pas est traité
    # comme un dépassement, jamais comme une attente sans fin.
    while time.time() < blocking_deadline:
        try:
            done, st = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            return 0
        if done:
            return status_of(st)
        time.sleep(0.02)
    return None

def group_alive():
    # Sonde le SEUL groupe créé ici, par signal 0 : jamais une recherche
    # globale, qui exposerait les lignes de commande d'autres processus.
    try:
        os.killpg(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False

def drain_group(until):
    while time.time() < until and group_alive():
        time.sleep(0.02)
    return not group_alive()

try:
    while True:
        remaining = deadline - time.time()
        if remaining <= 0:
            timed_out = True
            break
        readable, _, _ = select.select([fd], [], [], min(0.05, remaining))
        if readable:
            if drain() is None:
                # Le terminal est fermé. Ce n'est pas une fin : ce n'en est une
                # que si plus rien n'était à envoyer. Avec des réponses encore en
                # attente, l'enfant peut encore les lire ; on continue jusqu'à la
                # date limite plutôt que de le laisser sur sa faim.
                if not inputs:
                    break
                if time.time() - last_activity > quiet:
                    line = inputs.pop(0)
                    payload = line[5:] if line.startswith("@raw:") else line + "\n"
                    try:
                        os.write(fd, payload.encode("utf-8"))
                    except OSError:
                        break
                    last_activity = time.time()
            continue
        if inputs and (time.time() - last_activity) > quiet:
            line = inputs.pop(0)
            payload = line[5:] if line.startswith("@raw:") else line + "\n"
            try:
                os.write(fd, payload.encode("utf-8"))
            except OSError:
                break
            last_activity = time.time()
            continue
        if not inputs:
            polled = reap(time.time() + 0.05)
            if polled is not None:
                exit_code = polled
                break
except Watchdog:
    timed_out = True
    exit_code = None

if exit_code is None:
    # Terminal fermé ou délai échu : on attend le statut RÉEL jusqu'à la date
    # limite. Une fin normale n'est jamais interrompue par un signal.
    if not timed_out:
        exit_code = reap(deadline)
    if exit_code is None:
        timed_out = True

group_clean = True
if timed_out:
    # Dépassement réellement constaté. Le meneur peut être MORT alors qu'un
    # descendant du groupe — créé par pty.fork, donc sous notre seule
    # responsabilité — ignore TERM et HUP : frapper le meneur ne suffit pas.
    # On frappe le groupe entier, on ramène le meneur, puis on attend que le
    # groupe se vide ; en dernier recours seulement, le SIGKILL ferme le groupe.
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        pass
    if exit_code is None:
        exit_code = reap(time.time() + 2)
    group_clean = drain_group(time.time() + 2)
    if not group_clean:
        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            pass
        if exit_code is None:
            exit_code = reap(time.time() + 2)
        group_clean = drain_group(time.time() + 3)
    if exit_code is None:
        exit_code = -int(signal.SIGKILL)

while True:
    readable, _, _ = select.select([fd], [], [], 0.05)
    if not readable:
        break
    if drain() is None:
        break

try:
    os.close(fd)
except OSError:
    pass

emit(exit_code, chunks, timed_out, len(inputs), group_clean)
`;

type PtySpec = { cmd: string[]; inputs: string[]; timeout?: number; quiet?: number };

/**
 * Invocation du pilote, séparée de son exécution pour être vérifiable : la
 * spécification ne voyage que sur stdin, l'environnement que par l'option env.
 */
export function ptyInvocation(spec: PtySpec, env: Record<string, string>) {
  return {
    command: 'python3',
    args: ['-c', PTY_DRIVER],
    input: JSON.stringify(spec),
    env: { ...process.env, ...env },
  };
}

/** Sonde un groupe de processus précis (signal 0) : jamais une recherche globale. */
function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function runPty(
  command: string[],
  options: { inputs?: string[]; env?: Record<string, string>; cwd?: string; timeout?: number; allowTimeout?: boolean } = {},
): PtyResult {
  const probe = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    // Pas de faux succès ni de silence : sans python3, le test PTY échoue et le
    // rapport le dit, au lieu de compter un parcours fantôme pour du réel.
    throw new Error("python3 est requis pour le test PTY de l'assistant (stdlib uniquement) ; installez-le au lieu de masquer ce test.");
  }
  const invocation = ptyInvocation(
    { cmd: command, inputs: options.inputs ?? [], timeout: options.timeout ?? 30 },
    options.env ?? {},
  );
  const result = spawnSync(invocation.command, invocation.args, {
    encoding: 'utf8',
    input: invocation.input,
    env: invocation.env,
    maxBuffer: 32 * 1024 * 1024,
    // Garde dure : un pilote qui s'accrocherait malgré son propre filet ne
    // peut pas geler la suite entière. Le délai est tué, le test échoue.
    timeout: Math.round(((options.timeout ?? 30) + 25) * 1000),
  });
  if (result.error) {
    throw new Error(`harnais PTY interrompu : ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`harnais PTY en échec (statut ${result.status}) : ${result.stderr.slice(0, 500)}`);
  }
  const line = result.stdout.trim().split('\n').filter(Boolean).pop() ?? '';
  let parsed: PtyResult;
  try {
    parsed = JSON.parse(line) as PtyResult;
  } catch {
    throw new Error(`sortie PTY illisible : ${line.slice(0, 300)}`);
  }
  // Un dépassement de délai n'est jamais un résultat ordinaire : hors le test
  // qui l'éprouve volontairement, il échoue le test au lieu de le laisser
  // passer sur une sortie tronquée.
  if (parsed.timedOut && !options.allowTimeout) {
    throw new Error(`délai PTY dépassé sur ${command.join(' ')} : ${parsed.output.slice(-800)}`);
  }
  return parsed;
}

// ── Pack factice : copie du pack réel, installateur remplacé par un enregistreur
// La structure reproduit le dépôt réel (racine/deploy/linux/{bin,lib}) pour que
// la résolution de --pack-root et de TEMPO_PACK_DIR soit exactement celle du pack.
function fakePack(): FakePack {
  const dir = track(realpathSync(mkdtempSync(path.join(tmpdir(), 'tempo-wizard-pack-'))));
  const linux = path.join(dir, 'deploy', 'linux');
  mkdirSync(path.join(linux, 'bin'), { recursive: true });
  mkdirSync(path.join(linux, 'lib'), { recursive: true });
  copyFileSync(WIZARD, path.join(linux, 'bin', 'tempo-install-wizard.sh'));
  copyFileSync(STATE_VALIDATOR, path.join(linux, 'bin', 'tempo-state.mjs'));
  copyFileSync(path.join(PACK, 'lib', 'common.sh'), path.join(linux, 'lib', 'common.sh'));
  copyFileSync(path.join(PACK, 'lib', 'install-wizard.sh'), path.join(linux, 'lib', 'install-wizard.sh'));

  // Installateur FACTICE : aucune mutation, aucun apt, aucun Docker, aucun état.
  // Il enregistre exactement le chariot reçu, séparé par des octets nuls.
  // TEMPO_WIZARD_FAKE_HOLD le maintient vivant : le Ctrl-C testé tombe alors
  // APRÈS le lancement réel, et non plus pendant les questions.
  const installer = path.join(linux, 'bin', 'install-tempo.sh');
  writeFileSync(installer, [
    '#!/usr/bin/env bash',
    '# installateur FACTICE — réservé aux tests d interaction de l assistant.',
    '# Il n installe rien : il enregistre les arguments recus, tels quels.',
    'printf \'%s\\0\' "$@" > "${TEMPO_WIZARD_FAKE_LOG:?}"',
    'printf \'installateur factice : %s argument(s) recu(s)\\n\' "$#"',
    'if [ "${TEMPO_WIZARD_FAKE_READ_STDIN:-0}" = "1" ]; then',
    '  if [ -t 0 ]; then printf "backend-stdin=tty\\n"; else printf "backend-stdin=non-tty\\n"; fi',
    '  if IFS= read -r -t 2 swallowed; then printf "backend-read=consumed\\n"; else printf "backend-read=eof\\n"; fi',
    'fi',
    'if [ -n "${TEMPO_WIZARD_FAKE_MARKER:-}" ]; then : > "$TEMPO_WIZARD_FAKE_MARKER"; fi',
    'if [ "${TEMPO_WIZARD_FAKE_HOLD:-0}" = "1" ]; then',
    '  printf \'installateur factice : en cours d exécution\\n\'',
    '  sleep "${TEMPO_WIZARD_FAKE_HOLD_SECONDS:-30}"',
    'fi',
    'exit "${TEMPO_WIZARD_FAKE_EXIT:-0}"',
    '',
  ].join('\n'), { mode: 0o755 });

  // Détection rendue déterministe sur tout hôte : une seule IP candidate, et
  // aucun port annoncé comme occupé.
  const fakeBin = track(mkdtempSync(path.join(tmpdir(), 'tempo-wizard-bin-')));
  writeFileSync(path.join(fakeBin, 'ip'), [
    '#!/bin/sh',
    'printf \'2: eth0    inet 192.0.2.50/24 brd 192.0.2.255 scope global eth0\\n\'',
    '',
  ].join('\n'), { mode: 0o755 });
  writeFileSync(path.join(fakeBin, 'ss'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  return {
    dir,
    log: path.join(dir, 'fake-argv.log'),
    fakeBin,
    wizard: path.join(linux, 'bin', 'tempo-install-wizard.sh'),
    installer,
  };
}

// Le parcours historique — l'installateur crée lui-même l'administrateur à
// partir de questions posées en terminal — est désormais un opt-in d'exploitant.
// Les essais ci-dessous le couvrent tel quel ; le parcours par défaut, où le
// premier compte naît dans le navigateur, a son propre bloc en fin de fichier.
function wizardEnvironment(pack: FakePack, extra: Record<string, string> = {}): Record<string, string> {
  return {
    TEMPO_WIZARD_FAKE_LOG: pack.log,
    TEMPO_WIZARD_ADMIN_SETUP: 'installer',
    PATH: `${pack.fakeBin}:${process.env.PATH ?? ''}`,
    ...extra,
  };
}

function runWizard(pack: FakePack, args: string[], inputs: string[], extraEnv: Record<string, string> = {}): PtyResult {
  return runPty(['bash', pack.wizard, ...args], {
    inputs,
    env: wizardEnvironment(pack, extraEnv),
    timeout: 45,
  });
}

function readArgv(logFile: string): string[] {
  const tokens = readFileSync(logFile).toString('utf8').split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') tokens.pop();
  return tokens;
}

function tempDir(prefix: string): string {
  return track(realpathSync(mkdtempSync(path.join(tmpdir(), prefix))));
}

// Parcours complet nominal, valeurs par défaut acceptées à l'Entrée.
function happyPathInputs(stateDir: string, organization = 'nova livraison'): string[] {
  return [
    stateDir,      // répertoire d'état
    '',            // IP détectée acceptée
    '',            // interface d'écoute (par défaut l'IP servie)
    '',            // port HTTPS
    '',            // port HTTP
    organization,  // organisation
    'admin@nova.lan',
    '',            // prénom par défaut
    '',            // nom par défaut
    '',            // menu : continuer
    'OUI',         // confirmation explicite
  ];
}

const INSTANCE_ID = 'a1b2c3d4e5f6071829';

function initArguments(overrides: Record<string, string> = {}): string[] {
  const base: Record<string, string> = {
    lanHost: '192.0.2.50',
    lanBind: '192.0.2.50',
    httpsPort: '443',
    httpPort: '80',
    organization: 'nova',
    adminEmail: 'admin@nova.lan',
    adminFirstName: 'Administrateur',
    adminLastName: 'Tempo',
    devAdminLogin: 'admin',
    authorityUrl: 'http://tempo-prod:3000/api/internal/identity',
    version: 'linux-20261025T091534Z-f2c553c',
    sourceSha: 'b'.repeat(40),
    postgresImage: `postgres@sha256:${'d'.repeat(64)}`,
    caddyImage: `caddy@sha256:${'e'.repeat(64)}`,
    ...overrides,
  };
  return Object.entries(base).map(([key, value]) => `${key}=${value}`);
}

// État d'instance réel, écrit par l'implémentation exportée du validateur.
function createInstance(stateDir: string, overrides: Record<string, string> = {}): string {
  mkdirSync(stateDir, { recursive: true });
  const target = path.join(stateDir, 'instance.json');
  const created = spawnSync('node', [STATE_VALIDATOR, 'init', target, INSTANCE_ID, ...initArguments(overrides)], { encoding: 'utf8' });
  expect(created.status, created.stderr).toBe(0);
  return target;
}

// ── Fonctions de la bibliothèque, jouées dans un vrai shell ───────────────────
// Citation shell d'une valeur arbitraire (apostrophes, accents, espaces) : les
// jeux d'essai ne doivent pas dépendre de ce qui est ou non inoffensif.
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function libShell(script: string, env: Record<string, string> = {}) {
  const source = `source '${path.join(PACK, 'lib', 'common.sh')}'; source '${path.join(PACK, 'lib', 'install-wizard.sh')}'; ${script}`;
  // Chemin absolu : certains cas testent un PATH volontairement pauvre (sans
  // Node), et l'interpréteur doit rester trouvable dans ce cas-là aussi.
  return spawnSync('/bin/bash', ['-c', source], { encoding: 'utf8', env: { ...process.env, ...env } });
}

describe('harnais PTY lui-même : issues distinctes, aucun faux délai, aucun orphelin', () => {
  it('ferme stdin du backend sans interaction et préserve la réponse destinée au parent', () => {
    const pack = fakePack();
    const stateDir = tempDir('tempo-wizard-followup-state-');
    const run = runPty(['bash', '-c', 'bash "$1" --pack-root "$2" || exit $?; IFS= read -r following; printf "parent-followup=%s\\n" "$following"', 'wizard-followup', pack.wizard, pack.dir], {
      inputs: [...happyPathInputs(stateDir), 'POST-WIZARD-PUBLIC'],
      env: wizardEnvironment(pack, { TEMPO_WIZARD_FAKE_READ_STDIN: '1' }),
      timeout: 30,
    });
    expect(run.exit).toBe(0);
    expect(run.output).toContain('backend-stdin=non-tty');
    expect(run.output).toContain('backend-read=eof');
    expect(run.output).not.toContain('backend-read=consumed');
    expect(run.output).toContain('parent-followup=POST-WIZARD-PUBLIC');
  }, 40_000);
  it('rend le statut d’une commande qui se termine normalement, sans marqueur de délai', () => {
    const run = runPty(['bash', '-c', 'printf "sortie\\n"; exit 0'], { inputs: [] });
    expect(run.timedOut).toBe(false);
    expect(run.exit).toBe(0);
    expect(run.output).toContain('sortie');
    expect(run.output).not.toContain('@@PTY_TIMEOUT@@');
  }, 30_000);

  it('propage un code de sortie non nul sans le confondre avec un délai', () => {
    const run = runPty(['bash', '-c', 'exit 3'], { inputs: [] });
    expect(run.timedOut).toBe(false);
    expect(run.exit).toBe(3);
  }, 30_000);

  it('distingue une mort par signal d’une sortie normale', () => {
    const run = runPty(['bash', '-c', 'kill -TERM $$'], { inputs: [] });
    expect(run.timedOut).toBe(false);
    expect(run.exit).toBe(-15);
  }, 30_000);

  it('n’impute pas une fin normale à un délai quand des réponses restent en attente', () => {
    // L'enfant meurt avant d'avoir consommé les réponses : c'est une fin
    // normale, pas un dépassement. L'ancienne version tuait alors le processus.
    const run = runPty(['bash', '-c', 'printf "court\\n"'], { inputs: ['une', 'deux', 'trois'] });
    expect(run.timedOut).toBe(false);
    expect(run.exit).toBe(0);
    expect(run.output).toContain('court');
  }, 30_000);

  it('arrête le seul groupe possédé sur un vrai délai, sans laisser de descendant', () => {
    const marker = `tempo-pty-timeout-${process.pid}-${Date.now()}`;
    const run = runPty(['bash', '-c', `printf '%s\\n' ${marker}; sleep 30`], {
      inputs: [],
      timeout: 2,
      allowTimeout: true,
    });
    expect(run.timedOut).toBe(true);
    expect(run.output).toContain(marker);
    // Sonde du groupe créé par le test, pas une recherche dans tous les args de
    // ps : chercher du texte dans ps exposerait les lignes d'autres processus.
    expect(run.pgid, 'le pilote doit rendre le groupe qu’il a créé').not.toBeNull();
    expect(run.groupClean).toBe(true);
    expect(groupExists(run.pgid!)).toBe(false);
  }, 60_000);

  it('supprime le groupe possédé même quand un descendant ignore TERM et HUP', () => {
    // Le meneur meurt sur SIGTERM ; le descendant, lui, ignore TERM et HUP.
    // Sans nettoyage du groupe après la mort du meneur, il survivrait au test.
    const marker = `tempo-pty-stubborn-${process.pid}-${Date.now()}`;
    let pgid: number | null = null;
    try {
      const run = runPty(['bash', '-c', `printf '%s\\n' ${marker}; bash -c 'trap "" TERM HUP; sleep 30' & wait`], {
        inputs: [],
        timeout: 2,
        allowTimeout: true,
      });
      expect(run.timedOut).toBe(true);
      expect(run.output).toContain(marker);
      expect(run.exit).toBe(-15);
      pgid = run.pgid;
      expect(pgid, 'le pilote doit rendre le groupe qu’il a créé').not.toBeNull();
      expect(run.groupClean).toBe(true);
      expect(groupExists(pgid!)).toBe(false);
    } finally {
      // Secours borné : si une assertion échoue, rien ne reste en vie.
      if (pgid !== null) {
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {
          // déjà parti
        }
      }
    }
  }, 60_000);

  it('ne fait jamais voyager l’environnement dans argv ni dans la spécification', () => {
    const canary = `CANARY-ENV-${Date.now()}`;
    const invocation = ptyInvocation({ cmd: ['true'], inputs: ['réponse publique'] }, { TEMPO_TEST_CANARY: canary });
    // argv ne porte que l'interpréteur, l'option -c et le source du pilote.
    expect(invocation.args).toEqual(['-c', expect.any(String)]);
    expect(invocation.args.join(' ')).not.toContain(canary);
    expect(invocation.args.join(' ')).not.toContain('TEMPO_TEST_CANARY');
    // La spec (stdin) ne contient que commande, réponses publiques et minuteries.
    expect(invocation.input).not.toContain(canary);
    expect(invocation.input).not.toContain('TEMPO_TEST_CANARY');
    expect(invocation.input).not.toContain('PATH=');
    // L'environnement, lui, est bien transmis à l'enfant — par l'option env.
    expect(invocation.env.TEMPO_TEST_CANARY).toBe(canary);

    // Preuve comportementale : l'enfant lit la variable, mais sa valeur ne
    // jamais apparaître dans la sortie rendue.
    const run = runPty(['bash', '-c', 'if [ -n "${TEMPO_TEST_CANARY:-}" ]; then echo recu; else echo absent; fi'], {
      inputs: [],
      env: { TEMPO_TEST_CANARY: canary },
    });
    expect(run.output).toContain('recu');
    expect(run.output).not.toContain(canary);
  }, 30_000);
});

describe('bibliothèque de l’assistant : validateurs, défauts et citation', () => {
  it('normalise l’organisation comme l’installateur, sans rien valider d’affaibli', () => {
    const result = libShell(`printf '%s' "$(wizard_normalize_organization '  Nova_Dev 2 ')"`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('nova-dev-2');
  });

  it('accepte une IPv4 et un nom d’hôte, refuse « 1.2.3 » comme le fait l’installateur', () => {
    for (const good of ['192.168.1.50', 'tempo.lan', 'web1.dc2.rack3.lab4.example']) {
      const accepted = libShell(`wizard_check wizard_v_lan_host '${good}'`);
      expect(accepted.status, `${good} refusé : ${accepted.stderr}`).toBe(0);
    }
    for (const bad of ['1.2.3', '999.1.1.1', 'tempo lan', '-tempo']) {
      const refused = libShell(`wizard_check wizard_v_lan_host '${bad}'`);
      expect(refused.status, `${bad} accepté`).not.toBe(0);
    }
  });

  it('rejette un courriel, un slug et un port invalides avec un message utile', () => {
    expect(libShell(`wizard_check wizard_v_email 'pas un email'`).status).not.toBe(0);
    expect(libShell(`wizard_check wizard_v_slug 'ab'`).status).not.toBe(0);
    expect(libShell(`wizard_check wizard_v_https_port '70000'`).status).not.toBe(0);
  });

  it('applique la règle de nom de l’état d’instance quand Node est présent', () => {
    expect(libShell(`wizard_check wizard_v_person_name 'Élodie'`).status).toBe(0);
    expect(libShell(`wizard_check wizard_v_person_name 'Admin2'`).status).not.toBe(0);
    expect(libShell(`wizard_check wizard_v_person_name '   '`).status).not.toBe(0);
  });

  // Sans Node — cas réel du premier lancement, où l'assistant est justement là
  // pour l'installer — le contrat du validateur d'état doit quand même être
  // appliqué AVANT toute mutation, sans plage de collation instable.
  function nodelessPath(): string {
    // PATH volontairement pauvre : les seuls outils que le validateur sans
    // Node invoque (dump hexadécimal, tri, message d'erreur), jamais Node.
    const dir = track(mkdtempSync(path.join(tmpdir(), 'tempo-wizard-nonode-')));
    for (const tool of ['od', 'tr', 'sed', 'dirname', 'basename']) {
      for (const candidate of [`/usr/bin/${tool}`, `/bin/${tool}`]) {
        if (existsSync(candidate)) {
          symlinkSync(candidate, path.join(dir, tool));
          break;
        }
      }
    }
    return dir;
  }

  // L'alphabet n'est pas recopié ici : il est relu dans tempo-state.mjs et la
  // comparaison porte sur chaque caractère de la plage, isolé puis intérieur.
  // C'est ce contrôle qui a manqué quand Ü, Ý, Þ et ß passaient à travers.
  it('compare exhaustivement son alphabet sans Node à celui du validateur de référence', () => {
    const reference = readFileSync(STATE_VALIDATOR, 'utf8').match(/const LETTERS = '([^']+)'/);
    expect(reference, "l'alphabet de référence doit rester lisible dans tempo-state.mjs").not.toBeNull();
    // La source écrit l'alphabet dans une chaîne JavaScript : les séquences
    // \u00C0 y sont doublées. C'est la VALEUR de cette chaîne qu'il faut
    // comparer, pas son texte source — sinon « \\u00C0 » devient une classe
    // littérale et le test compare autre chose que la règle de référence.
    const letters = reference![1].replace(/\\\\/g, '\\');
    const accepted = new RegExp(`^[${letters}](?:[${letters}' -]{0,58}[${letters}])?$`);

    const candidates: string[] = [];
    for (let code = 0x20; code <= 0xff; code += 1) candidates.push(String.fromCodePoint(code));
    for (const code of [0x100, 0x152, 0x178, 0x2717, 0x2019, 0x0301]) candidates.push(String.fromCodePoint(code));

    const env = { ...process.env, PATH: nodelessPath(), LC_ALL: 'C', LANG: 'C' };
    const probe = (values: string[]) => {
      const script = `source '${path.join(PACK, 'lib', 'common.sh')}'; source '${path.join(PACK, 'lib', 'install-wizard.sh')}'; `
        + `for v in "$@"; do if ( wizard_v_person_name "$v" ) >/dev/null 2>&1; then printf 'OK\\t%s\\n' "$v"; else printf 'NO\\t%s\\n' "$v"; fi; done; exit 0`;
      const result = spawnSync('/bin/bash', ['-c', script, 'sonde', ...values], { encoding: 'utf8', env });
      expect(result.status, result.stderr).toBe(0);
      const verdicts = new Map<string, boolean>();
      for (const line of result.stdout.split('\n')) {
        if (!line.includes('\t')) continue;
        const [verdict, value] = line.split('\t');
        verdicts.set(value, verdict === 'OK');
      }
      return verdicts;
    };

    const label = (value: string) => `« ${value} » (U+${value.codePointAt(0)!.toString(16).toUpperCase()})`;
    const isolated = probe(candidates);
    const interior = probe(candidates.map((value) => `A${value}z`));
    for (const candidate of candidates) {
      expect(isolated.get(candidate), `isolé ${label(candidate)}`).toBe(accepted.test(candidate));
      expect(interior.get(`A${candidate}z`), `intérieur ${label(candidate)}`).toBe(accepted.test(`A${candidate}z`));
    }

    // Les quatre lettres que la revue a trouvées refusées, nommément.
    for (const letter of ['Ü', 'Ý', 'Þ', 'ß']) {
      expect(isolated.get(letter), `${letter} doit être accepté, comme le validateur de référence`).toBe(true);
    }
    // Et les deux signes que la référence exclut, aux mêmes emplacements.
    expect(isolated.get('×')).toBe(false);
    expect(isolated.get('÷')).toBe(false);
    expect(interior.get('A×z')).toBe(false);
    expect(interior.get('A÷z')).toBe(false);

    // Limites de longueur, en caractères et non en octets.
    expect(probe(['é'.repeat(60)]).get('é'.repeat(60))).toBe(true);
    expect(probe(['é'.repeat(61)]).get('é'.repeat(61))).toBe(false);
    expect(probe(['a'.repeat(60)]).get('a'.repeat(60))).toBe(true);
    expect(probe(['a'.repeat(61)]).get('a'.repeat(61))).toBe(false);
  });

  it('valide les noms sans Node, sous la locale du système comme sous LC_ALL=C', () => {
    const pathWithoutNode = nodelessPath();
    // Le PATH reste explicitement pauvre : c'est lui, et lui seul, qui exclut
    // Node de la résolution.
    const which = spawnSync('/bin/sh', ['-c', 'command -v node'], { encoding: 'utf8', env: { ...process.env, PATH: pathWithoutNode } });
    expect(which.stdout.trim(), 'le PATH de ce test doit exclure Node').toBe('');
    for (const locale of ['C', 'C.UTF-8', 'en_US.UTF-8']) {
      const env = { PATH: pathWithoutNode, LC_ALL: locale, LANG: locale };
      // Œ (U+0152) est hors du contrat de référence, qui s'arrête à U+00FF :
      // le refuser ici est conforme, pas plus permissif ni plus strict.
      for (const good of ['a', 'Élodie', 'Anne-Marie', "O'Connor", 'a b', 'Zoé', 'François', 'Éàâçëïôûü']) {
        const accepted = libShell(`wizard_check wizard_v_person_name ${shQuote(good)}`, env);
        expect(accepted.status, `${locale} : « ${good} » refusé — ${accepted.stdout}${accepted.stderr}`).toBe(0);
      }
      for (const bad of ['123', 'Admin2', '2', '×', '÷', '-Tempo', 'Tempo-', '', '   ', 'a-b-', 'a--', 'Tempo.', 'Œuvre', 'a'.repeat(61)]) {
        const refused = libShell(`wizard_check wizard_v_person_name ${shQuote(bad)}`, env);
        expect(refused.status, `${locale} : « ${bad} » accepté`).not.toBe(0);
      }
      // 60 caractères passent, 61 sont refusés : la borne est en caractères,
      // pas en octets — d'où le test avec des lettres accentuées.
      expect(libShell(`wizard_check wizard_v_person_name ${shQuote('é'.repeat(60))}`, env).status).toBe(0);
      expect(libShell(`wizard_check wizard_v_person_name ${shQuote('é'.repeat(61))}`, env).status).not.toBe(0);
    }
  });

  it('refuse un prénom hors contrat pendant le parcours, avant toute mutation', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const inputs = [
      ...happyPathInputs(stateDir).slice(0, 9),
      '8',        // corriger le prénom
      '123',      // refusé par le contrat, redemandé
      'Élodie',
      '',
      'OUI',
    ];
    const run = runWizard(pack, [], inputs);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain('Nom invalide');
    expect(readArgv(pack.log)[readArgv(pack.log).indexOf('--admin-first-name') + 1]).toBe('Élodie');
  }, 60_000);

  it('rend une commande de relance réellement exécutable après un échec précoce', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const run = runWizard(pack, [], happyPathInputs(stateDir), { TEMPO_WIZARD_FAKE_EXIT: '1' });
    expect(run.exit).toBe(1);
    // current-package n'existe pas encore : il ne doit pas être inventé.
    expect(run.output).not.toContain('current-package');
    // Aucun état n'existe encore : la relance doit reproduire l'opt-in du
    // parcours historique, sinon elle rouvrirait l'autre parcours.
    const match = run.output.match(/sudo TEMPO_WIZARD_ADMIN_SETUP=installer '([^']+)' --assistant --state-dir/);
    expect(match, run.output.slice(-800)).not.toBeNull();
    const target = match![1];
    expect(existsSync(target), `chemin de relance inexistant : ${target}`).toBe(true);
    expect(statSync(target).mode & 0o111).not.toBe(0);
  }, 60_000);

  it('propose current-package dès qu’il existe réellement', () => {
    const pack = fakePack();
    const stateDir = tempDir('tempo-wizard-existing-');
    createInstance(stateDir);
    const packaged = path.join(stateDir, 'current-package');
    mkdirSync(packaged, { recursive: true });
    writeFileSync(path.join(packaged, 'install-tempo.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const run = runWizard(pack, ['--state-dir', stateDir], ['', 'OUI']);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain(`sudo '${path.join(packaged, 'install-tempo.sh')}' --assistant --state-dir '${stateDir}'`);
  }, 60_000);

  it('refuse un répertoire d’état relatif ou racine', () => {
    expect(libShell(`wizard_check wizard_v_state_dir 'relatif/etat'`).status).not.toBe(0);
    for (const value of ['/', '//', '/./', '/tmp/..']) {
      expect(libShell(`wizard_check wizard_v_state_dir ${shQuote(value)}`).status, value).not.toBe(0);
    }
    const owned = tempDir('tempo-wizard-directory-');
    const rootLink = path.join(owned, 'root-link');
    symlinkSync('/', rootLink);
    expect(libShell(`wizard_check wizard_v_state_dir ${shQuote(rootLink)}`).status).not.toBe(0);
    const newState = path.join(owned, "état Tempo d'Olivier", 'instance');
    expect(libShell(`wizard_check wizard_v_state_dir ${shQuote(newState)}`).status).toBe(0);
    expect(existsSync(newState), 'la validation du chemin ne doit rien créer').toBe(false);
    expect(libShell(`wizard_check wizard_v_state_dir '/var/lib/tempo-linux'`).status).toBe(0);
  });

  it('valide les ports en décimal sans accepter de valeur hors limites', () => {
    for (const value of ['1', '080', '0443', '65535']) {
      expect(libShell(`wizard_check wizard_v_https_port ${shQuote(value)}`).status, value).toBe(0);
    }
    for (const value of ['0', '00000', '65536', '-80', '1e2', '999999']) {
      expect(libShell(`wizard_check wizard_v_http_port ${shQuote(value)}`).status, value).not.toBe(0);
    }
  });

  // Défaut 4 : une valeur proposée n'a aucun droit de passage.
  it('soumet la valeur par défaut au même validateur qu’une valeur tapée', () => {
    const refused = libShell(`wizard_read WIZ_TEST host '999.1.1.1' 1 wizard_v_lan_host; printf 'RET=%s' "$WIZ_TEST"`, {});
    // L'Entrée renvoyée par le shell non interactif ferme la saisie : la valeur
    // invalide proposée ne doit jamais être retenue.
    expect(refused.stdout).not.toContain('RET=999.1.1.1');
  });

  it('cite les chemins des commandes rendues, espaces et apostrophes compris', () => {
    const quoted = libShell(`wizard_shell_quote "/var/lib/tempo state/O'Brien"`);
    expect(quoted.status, quoted.stderr).toBe(0);
    expect(quoted.stdout).toBe(`'/var/lib/tempo state/O'\\''Brien'`);
    // La citation rendue se dé-cite exactement : c'est ce que l'exploitant colle.
    const roundTrip = libShell(`value=$(wizard_shell_quote "/tmp/a b/c'd"); eval "printf '%s' $value"`);
    expect(roundTrip.stdout).toBe("/tmp/a b/c'd");
  });
});

describe('assistant : parcours complet d’une installation neuve (PTY réel)', () => {
  it('transmet au vrai installateur exactement les arguments validés, espaces et accents compris', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const inputs = [
      stateDir,
      '',                 // IP détectée
      '',                 // interface
      '8443',             // port HTTPS personnalisé
      '8080',             // port HTTP
      'Acme Livraison',   // organisation brute, normalisée par l'assistant
      'gestionnaire@acme.lan',
      'Élodie Marie',
      "O'Connor",
      '',                 // menu : continuer
      'OUI',
    ];
    const run = runWizard(pack, [], inputs);
    expect(run.output).toContain('installateur factice');
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain('Tempo est installé');
    // L'URL publique rendue porte le port personnalisé choisi.
    expect(run.output).toContain('https://192.0.2.50:8443');
    // Commandes d'exploitation annoncées : santé, identifiants privés, CA publique.
    expect(run.output).toContain('tempo-health.sh --state-dir');
    expect(run.output).toContain('secrets/initial-credentials.txt');
    expect(run.output).toContain('tempo-export-ca.sh');
    expect(run.output).toContain('tempo-lan-root-ca.crt');
    expect(run.output).toContain('systemctl enable --now docker.service');

    const argv = readArgv(pack.log);
    expect(argv).toEqual([
      '--pack-root', pack.dir,
      '--state-dir', stateDir,
      '--lan-host', '192.0.2.50',
      '--lan-bind', '192.0.2.50',
      '--https-port', '8443',
      '--http-port', '8080',
      '--organization', 'acme-livraison',
      '--admin-email', 'gestionnaire@acme.lan',
      '--admin-first-name', 'Élodie Marie',
      '--admin-last-name', "O'Connor",
      '--non-interactive',
    ]);
    // Aucun secret ne circule dans la ligne de commande.
    expect(argv.join(' ')).not.toMatch(/PASSWORD|TOKEN|SECRET|_KEY/i);
  }, 60_000);

  // Défaut 1 : l'option de l'exploitant n'est pas effacée par la question.
  it('propose le --state-dir demandé et le conserve sur une Entrée', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'tempo-requested-state');
    const inputs = ['', '', '', '', '', 'nova', 'admin@nova.lan', '', '', '', 'OUI'];
    const run = runWizard(pack, ['--state-dir', stateDir], inputs);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain(stateDir);
    const argv = readArgv(pack.log);
    expect(argv[argv.indexOf('--state-dir') + 1]).toBe(stateDir);
    expect(argv.join(' ')).not.toContain('/var/lib/tempo-linux');
  }, 60_000);

  it('redemande chaque valeur invalide jusqu’à obtention d’une valeur correcte', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const inputs = [
      stateDir,
      '',
      '',
      '',
      '',
      'ab',                       // slug trop court → refusé puis redemandé
      'nova',
      'pas-un-email',             // courriel invalide → refusé puis redemandé
      'admin@nova.lan',
      '',
      '',
      '',
      'OUI',
    ];
    const run = runWizard(pack, [], inputs);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain('invalide');
    const argv = readArgv(pack.log);
    expect(argv[argv.indexOf('--organization') + 1]).toBe('nova');
    expect(argv[argv.indexOf('--admin-email') + 1]).toBe('admin@nova.lan');
  }, 60_000);

  it('refuse deux ports identiques et fait reprendre le port HTTP', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const inputs = [
      stateDir, '', '', '8443', '8443', '8080',
      'nova', 'admin@nova.lan', '', '', '', 'OUI',
    ];
    const run = runWizard(pack, [], inputs);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain('distincts');
    const argv = readArgv(pack.log);
    expect(argv[argv.indexOf('--https-port') + 1]).toBe('8443');
    expect(argv[argv.indexOf('--http-port') + 1]).toBe('8080');
  }, 60_000);

  it.each([
    { https: '443', duplicate: '0443', corrected: '00080', http: '80' },
    { https: '80', duplicate: '080', corrected: '00443', http: '443' },
  ])('normalise les ports décimaux dès la première saisie ($https / $duplicate)', ({ https, duplicate, corrected, http }) => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const run = runWizard(pack, [], [
      stateDir, '', '', https, duplicate, corrected,
      'nova', 'admin@nova.lan', '', '', '', 'OUI',
    ]);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain('Les ports HTTP et HTTPS doivent être distincts');
    const argv = readArgv(pack.log);
    expect(argv[argv.indexOf('--https-port') + 1]).toBe(https);
    expect(argv[argv.indexOf('--http-port') + 1]).toBe(http);
  }, 60_000);

  it('valide aussi une adresse détectée choisie par son numéro', () => {
    const pack = fakePack();
    writeFileSync(path.join(pack.fakeBin, 'ip'), [
      '#!/bin/sh',
      "printf '2: eth0 inet 192.0.2.50/24 scope global eth0\\n3: eth1 inet 999.1.1.1/24 scope global eth1\\n'",
      '',
    ].join('\n'), { mode: 0o755 });
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const run = runWizard(pack, [], [stateDir, '2', '01', ...happyPathInputs(stateDir).slice(2)]);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain('Adresse détectée refusée');
    const argv = readArgv(pack.log);
    expect(argv[argv.indexOf('--lan-host') + 1]).toBe('192.0.2.50');
  }, 60_000);

  it('permet le retour et la correction d’un champ avant confirmation', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const inputs = [
      ...happyPathInputs(stateDir).slice(0, 9), // jusqu'au nom inclus
      '8',                                        // corriger le prénom
      'Anne-Marie',
      '',                                         // menu : continuer
      'OUI',
    ];
    const run = runWizard(pack, [], inputs);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    const argv = readArgv(pack.log);
    expect(argv[argv.indexOf('--admin-first-name') + 1]).toBe('Anne-Marie');
    expect(argv[argv.indexOf('--admin-last-name') + 1]).toBe('Tempo');
  }, 60_000);

  it('rend des commandes finales copiables quand le chemin contient un espace', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-space-'), 'instance Tempo 2026');
    const run = runWizard(pack, [], happyPathInputs(stateDir));
    expect(run.exit, run.output.slice(-800)).toBe(0);
    // La commande rendue est citée : la coller dans un shell ne la découpe pas.
    expect(run.output).toContain(`--state-dir '${stateDir}'`);
    // current-package n'existe pas dans ce pack factice : la relance doit
    // pointer sur un installateur réellement présent, pas sur un chemin inventé.
    const relaunch = run.output.match(/sudo TEMPO_WIZARD_ADMIN_SETUP=installer '([^']+)' --assistant --state-dir/);
    expect(relaunch, run.output.slice(-600)).not.toBeNull();
    expect(existsSync(relaunch![1]), `chemin de relance inexistant : ${relaunch![1]}`).toBe(true);
  }, 60_000);
});

describe('assistant : ports distincts après corrections répétées (défaut 5)', () => {
  it.each([
    { field: '4', duplicate: '080', corrected: '00443', label: 'HTTPS' },
    { field: '5', duplicate: '0443', corrected: '00080', label: 'HTTP' },
  ])('normalise les ports décimaux après correction du port $label', ({ field, duplicate, corrected, label }) => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const run = runWizard(pack, [], [
      ...happyPathInputs(stateDir).slice(0, 9), field, duplicate, corrected, '', 'OUI',
    ]);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain(`reprenez le port ${label}`);
    const argv = readArgv(pack.log);
    expect(argv[argv.indexOf('--https-port') + 1]).toBe('443');
    expect(argv[argv.indexOf('--http-port') + 1]).toBe('80');
  }, 60_000);

  it('reprend le port HTTPS aussi longtemps que la paire reste identique', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const inputs = [
      ...happyPathInputs(stateDir).slice(0, 9),
      '4',        // corriger le port HTTPS
      '80',       // → égal au port HTTP : refusé, la reprise doit boucler
      '80',       // nouvelle collision, refusée à son tour
      '8443',     // enfin distinct
      '',         // menu : continuer
      'OUI',
    ];
    const run = runWizard(pack, [], inputs);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain('reprenez le port HTTPS');
    const argv = readArgv(pack.log);
    expect(argv[argv.indexOf('--https-port') + 1]).toBe('8443');
    expect(argv[argv.indexOf('--http-port') + 1]).toBe('80');
    expect(argv[argv.indexOf('--https-port') + 1]).not.toBe(argv[argv.indexOf('--http-port') + 1]);
  }, 60_000);

  it('reprend le port HTTP quand une correction l’aligne sur le port HTTPS', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const inputs = [
      ...happyPathInputs(stateDir).slice(0, 9),
      '5',        // corriger le port HTTP
      '443',      // → égal au port HTTPS : refusé
      '8080',
      '',
      'OUI',
    ];
    const run = runWizard(pack, [], inputs);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain('reprenez le port HTTP');
    const argv = readArgv(pack.log);
    expect(argv[argv.indexOf('--http-port') + 1]).toBe('8080');
    expect(argv[argv.indexOf('--https-port') + 1]).toBe('443');
  }, 60_000);
});

describe('assistant : annulation, EOF et Ctrl-C', () => {
  it('annule sur « a » au menu, sans créer l’état ni appeler l’installateur', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const run = runWizard(pack, [], [...happyPathInputs(stateDir).slice(0, 9), 'a']);
    expect(run.exit).toBe(0);
    expect(run.output).toContain('annulée');
    expect(existsSync(pack.log)).toBe(false);
    expect(existsSync(stateDir)).toBe(false);
  }, 60_000);

  it('annule quand la confirmation n’est pas « OUI »', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const run = runWizard(pack, [], [...happyPathInputs(stateDir).slice(0, 10), 'non']);
    expect(run.output).toContain('Confirmation absente');
    expect(run.output).toContain("rien n'a été installé");
    expect(existsSync(pack.log)).toBe(false);
  }, 60_000);

  it('sort proprement sur EOF (Ctrl-D, fin d’entrée) sans rien écrire', () => {
    const pack = fakePack();
    // Ctrl-D sur une ligne vide ferme le stdin du terminal : c'est bien un EOF,
    // pas une simple absence de réponse.
    const run = runWizard(pack, [], ['@raw:\u0004']);
    expect(run.output).toContain('Saisie interrompue');
    expect(existsSync(pack.log)).toBe(false);
  }, 60_000);

  it('rend la main sur Ctrl-C avant confirmation (code 130), installateur jamais appelé', () => {
    const pack = fakePack();
    const run = runWizard(pack, [], ['@raw:\u0003']);
    expect(run.exit, run.output.slice(-400)).toBe(130);
    expect(run.output).toContain('Interruption (INT) demandée');
    expect(run.output).toContain("Rien n'a été installé, écrit ni modifié sur cet hôte");
    expect(existsSync(pack.log)).toBe(false);
  }, 60_000);

  // Défaut 6 : après le lancement, le message ne doit plus prétendre que rien
  // n'a été touché.
  it('avoue une installation peut-être partielle si Ctrl-C tombe après le lancement', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const marker = path.join(tempDir('tempo-wizard-marker-'), 'installer-started');
    const run = runWizard(pack, [], [...happyPathInputs(stateDir), '@raw:\u0003'], {
      TEMPO_WIZARD_FAKE_HOLD: '1',
      TEMPO_WIZARD_FAKE_MARKER: marker,
      TEMPO_WIZARD_FAKE_HOLD_SECONDS: '20',
    });
    expect(run.exit, run.output.slice(-400)).toBe(130);
    // La preuve que l'installateur avait réellement démarré, pas seulement été choisi.
    expect(existsSync(marker)).toBe(true);
    expect(readArgv(pack.log)).toContain('--non-interactive');
    expect(run.output).toContain('installation est peut-être partielle');
    expect(run.output).toContain('Ne supprimez rien');
    expect(run.output).toContain("' --assistant --state-dir '");
    expect(run.output).not.toContain("Rien n'a été installé, écrit ni modifié sur cet hôte");
  }, 90_000);

  it('propage l’échec réel de l’installateur avec une erreur actionnable, sans faux succès', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const run = runWizard(pack, [], happyPathInputs(stateDir), { TEMPO_WIZARD_FAKE_EXIT: '1' });
    expect(run.exit).toBe(1);
    expect(run.output).toContain("s'est arrêté avec le code 1");
    expect(run.output).not.toContain('Tempo est installé');
    expect(run.output).toContain("' --assistant --state-dir '");
  }, 60_000);
});

describe('assistant : mode neuve ou relance, recalculé à chaque choix (défaut 2)', () => {
  it('bascule en relance quand le répertoire saisi contient déjà une instance', () => {
    const pack = fakePack();
    const stateDir = tempDir('tempo-wizard-existing-');
    createInstance(stateDir);
    // Démarré sans option : la saisie d'un état existant doit faire basculer le
    // mode, sans collecter ni transmettre de paramètres d'installation.
    const run = runWizard(pack, [], [stateDir, '', 'OUI']);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain('passage en relance');
    // Le résumé rendu est bien celui d'une relance, pas d'une installation neuve.
    expect(run.output).toContain("relance d'une instance existante");
    expect(run.output).not.toContain('Courriel de connexion');
    expect(readArgv(pack.log)).toEqual(['--pack-root', pack.dir, '--state-dir', stateDir, '--non-interactive']);
  }, 60_000);

  it('redevient installation neuve quand le menu vise un répertoire sans instance', () => {
    const pack = fakePack();
    const existingDir = tempDir('tempo-wizard-existing-');
    createInstance(existingDir);
    const freshDir = path.join(tempDir('tempo-wizard-fresh-'), 'instance');
    const inputs = [
      '1',           // changer de répertoire d'état
      freshDir,      // un répertoire sans instance
      '',            // IP détectée
      '',            // interface
      '',            // port HTTPS
      '',            // port HTTP
      'nova',
      'admin@nova.lan',
      '',
      '',
      '',            // menu : continuer
      'OUI',
    ];
    const run = runWizard(pack, ['--state-dir', existingDir], inputs);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain('installation neuve');
    expect(run.output).toContain('Courriel de connexion');
    const argv = readArgv(pack.log);
    expect(argv[argv.indexOf('--state-dir') + 1]).toBe(freshDir);
    // Une installation neuve doit transmettre tous les paramètres nécessaires.
    for (const option of ['--lan-host', '--lan-bind', '--https-port', '--http-port', '--organization', '--admin-email', '--admin-first-name', '--admin-last-name']) {
      expect(argv, `${option} manquant`).toContain(option);
    }
  }, 90_000);
});

describe('assistant : relance sur état existant, sans rotation (défaut 3)', () => {
  it('rend l’URL réellement persistée et ne transmet que le répertoire d’état', () => {
    const pack = fakePack();
    const stateDir = tempDir('tempo-wizard-existing-');
    const stateFile = createInstance(stateDir, { lanHost: '192.0.2.77', httpsPort: '8443', httpPort: '8080' });
    const before = readFileSync(stateFile, 'utf8');

    const run = runWizard(pack, ['--state-dir', stateDir], ['', 'OUI']);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain('Instance existante reconnue');
    expect(run.output).toContain('relance');
    // L'URL vient de l'état : ni vide, ni héritée d'une saisie antérieure.
    expect(run.output).toContain('https://192.0.2.77:8443');
    expect(run.output).not.toMatch(/Adresse LAN\s+https:\/\/\s/);
    // Aucune question de paramètre d'installation n'est posée à la relance.
    expect(run.output).not.toContain('Courriel de connexion');
    expect(readArgv(pack.log)).toEqual(['--pack-root', pack.dir, '--state-dir', stateDir, '--non-interactive']);
    // L'état n'a pas bougé d'un octet : ni rotation, ni réécriture.
    expect(readFileSync(stateFile, 'utf8')).toBe(before);
  }, 60_000);

  it('refuse un état invalide sans lire ni afficher un secret', () => {
    const pack = fakePack();
    const stateDir = tempDir('tempo-wizard-broken-');
    mkdirSync(path.join(stateDir, 'secrets'), { recursive: true });
    const canary = `CANARY-SECRET-${Date.now()}`;
    writeFileSync(path.join(stateDir, 'secrets', 'initial-credentials.txt'), `TEMPO_PASSWORD=${canary}\n`, { mode: 0o600 });
    writeFileSync(path.join(stateDir, 'instance.json'), '{ "pas": "un état" }\n', { mode: 0o600 });

    const run = runWizard(pack, ['--state-dir', stateDir], ['', 'OUI']);
    expect(run.exit).not.toBe(0);
    expect(run.output).toContain('invalide ou incomplet');
    expect(run.output).not.toContain(canary);
    expect(existsSync(pack.log)).toBe(false);
  }, 60_000);
});

describe('assistant : options opérateur, transmission bornée', () => {
  // Le profil jetable ne demande pas les valeurs qu'il impose lui-même.
  function disposableInputs(stateDir: string): string[] {
    return [stateDir, 'nova livraison', 'admin@nova.lan', '', '', '', 'OUI'];
  }

  it('transmet --disposable-test sur opt-in explicite et chemin _test, sans le demander', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-disposable-'), 'instance_test');
    const run = runWizard(pack, ['--state-dir', stateDir], disposableInputs(stateDir), { TEMPO_ALLOW_DISPOSABLE_TEST: '1' });
    expect(run.exit, run.output.slice(-800)).toBe(0);
    const argv = readArgv(pack.log);
    expect(argv).toContain('--disposable-test');
    expect(argv[argv.indexOf('--lan-host') + 1]).toBe('tempo.test');
    expect(argv[argv.indexOf('--lan-bind') + 1]).toBe('127.0.0.1');
    expect(argv[argv.indexOf('--organization') + 1]).toBe('nova-livraison');
    // Le profil imposé est affiché fidèlement, et ses valeurs ne sont pas demandées.
    expect(run.output).toContain('profil jetable');
    expect(run.output).not.toContain("Adresse d'écoute sur l'hôte");
  }, 60_000);

  it('refuse de corriger les champs réseau imposés par le profil jetable', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-disposable-'), 'instance_test');
    const inputs = [stateDir, 'nova', 'admin@nova.lan', '', '', '2', '', 'OUI'];
    const run = runWizard(pack, ['--state-dir', stateDir], inputs, { TEMPO_ALLOW_DISPOSABLE_TEST: '1' });
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain('imposés par le profil jetable');
    // La valeur réellement utilisée reste celle du profil, pas une saisie.
    const argv = readArgv(pack.log);
    expect(argv[argv.indexOf('--lan-host') + 1]).toBe('tempo.test');
    expect(argv[argv.indexOf('--lan-bind') + 1]).toBe('127.0.0.1');
    expect(argv[argv.indexOf('--https-port') + 1]).toBe('443');
    expect(argv[argv.indexOf('--http-port') + 1]).toBe('80');
  }, 60_000);

  it('refuse le profil jetable hors chemin _test dès l’ouverture, sans appeler l’installateur', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-disposable-'), 'instance');
    const run = runWizard(pack, ['--state-dir', stateDir], ['OUI'], { TEMPO_ALLOW_DISPOSABLE_TEST: '1' });
    expect(run.exit).not.toBe(0);
    expect(run.output).toContain('suffixé « _test »');
    expect(existsSync(pack.log)).toBe(false);
  }, 60_000);

  it('refuse le profil jetable si le répertoire est changé hors chemin _test en cours de route', () => {
    const pack = fakePack();
    const goodDir = path.join(tempDir('tempo-wizard-disposable-'), 'instance_test');
    const badDir = path.join(tempDir('tempo-wizard-disposable-'), 'instance');
    const inputs = [goodDir, 'nova', 'admin@nova.lan', '', '', '1', badDir];
    const run = runWizard(pack, ['--state-dir', goodDir], inputs, { TEMPO_ALLOW_DISPOSABLE_TEST: '1' });
    expect(run.exit).not.toBe(0);
    expect(run.output).toContain('suffixé « _test »');
    expect(existsSync(pack.log)).toBe(false);
  }, 60_000);

  it('transmet --skip-docker-install sur opt-in explicite seulement', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const run = runWizard(pack, [], happyPathInputs(stateDir), { TEMPO_WIZARD_SKIP_DOCKER_INSTALL: '1' });
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(readArgv(pack.log)).toContain('--skip-docker-install');
  }, 60_000);

  it('n’ajoute aucune option opérateur dans le parcours normal', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const run = runWizard(pack, [], happyPathInputs(stateDir));
    expect(run.exit, run.output.slice(-800)).toBe(0);
    const argv = readArgv(pack.log);
    expect(argv).not.toContain('--disposable-test');
    expect(argv).not.toContain('--skip-docker-install');
    expect(run.output).not.toContain('profil jetable');
  }, 60_000);
});

describe('assistant : CLI et garde-fous du point d’entrée', () => {
  it('--help affiche l’aide sans aucun effet de bord', () => {
    const pack = fakePack();
    const result = spawnSync('bash', [pack.wizard, '--help'], {
      encoding: 'utf8',
      env: { ...process.env, TEMPO_WIZARD_FAKE_LOG: pack.log },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('--state-dir');
    expect(result.stdout).toContain('--assistant');
    expect(existsSync(pack.log)).toBe(false);
  });

  it('refuse une option inconnue', () => {
    const pack = fakePack();
    const result = spawnSync('bash', [pack.wizard, '--inconnue'], {
      encoding: 'utf8',
      env: { ...process.env, TEMPO_WIZARD_FAKE_LOG: pack.log },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Option inconnue');
  });

  it('refuse de lire sans terminal et renvoie au mode sans interaction', () => {
    const pack = fakePack();
    const result = spawnSync('bash', [pack.wizard], {
      encoding: 'utf8',
      env: { ...process.env, TEMPO_WIZARD_FAKE_LOG: pack.log },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Aucun terminal interactif');
    expect(result.stderr).toContain('--non-interactive');
    expect(existsSync(pack.log)).toBe(false);
  });

  it('le point d’entrée du pack garde sa CLI et délègue à l’assistant sur demande', () => {
    // Sans terminal : zéro argument doit refuser clairement, jamais attendre.
    const bare = spawnSync('bash', [PACK_ENTRY], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    expect(bare.status).not.toBe(0);
    expect(bare.stderr).toContain('--non-interactive');

    // --assistant --help : l'aide de l'assistant, sans effet de bord.
    const help = spawnSync('bash', [PACK_ENTRY, '--assistant', '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("assistant d'installation");

    // La CLI historique reste documentée par l'installateur lui-même.
    const installerHelp = spawnSync('bash', [path.join(PACK, 'bin', 'install-tempo.sh'), '--help'], { encoding: 'utf8' });
    expect(installerHelp.status).toBe(0);
    expect(installerHelp.stdout).toContain('--non-interactive');
    expect(installerHelp.stdout).toContain('--assistant');
  });
});

// ── Parcours par défaut : le premier compte naît dans le navigateur ───────────
// L'assistant ne demande ni organisation ni administrateur. Il transmet
// --first-run-setup au backend, qui ouvre l'assistant de première installation
// de Tempo au lieu de créer un compte. Ces essais ne posent PAS l'opt-in du
// parcours historique.
describe('assistant : premier compte créé dans le navigateur (parcours par défaut)', () => {
  const firstRun = { TEMPO_WIZARD_ADMIN_SETUP: 'first-run' };

  // Répertoire d'état, adresse, interface, deux ports, menu, confirmation :
  // aucune question d'organisation ni d'administrateur.
  function firstRunInputs(stateDir: string): string[] {
    return [stateDir, '', '', '', '', '', 'OUI'];
  }

  it('ne pose aucune question de compte et transmet --first-run-setup sans identité', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const run = runWizard(pack, [], firstRunInputs(stateDir), firstRun);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).not.toContain("Nom de l'organisation");
    expect(run.output).not.toContain("Courriel de connexion de l'administrateur");
    expect(run.output).toContain('créé au premier lancement, dans le navigateur');
    const argv = readArgv(pack.log);
    expect(argv).toContain('--first-run-setup');
    expect(argv).toContain('--non-interactive');
    expect(argv[argv.indexOf('--state-dir') + 1]).toBe(stateDir);
    for (const forbidden of ['--organization', '--admin-email', '--admin-first-name', '--admin-last-name']) {
      expect(argv, `option inattendue : ${forbidden}`).not.toContain(forbidden);
    }
  }, 60_000);

  it('est le parcours suivi quand aucun opt-in n’est posé', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const run = runPty(['bash', pack.wizard], {
      inputs: firstRunInputs(stateDir),
      env: { TEMPO_WIZARD_FAKE_LOG: pack.log, PATH: `${pack.fakeBin}:${process.env.PATH ?? ''}` },
      timeout: 45,
    });
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(readArgv(pack.log)).toContain('--first-run-setup');
  }, 60_000);

  it('refuse de corriger un champ de compte : il n’y en a aucun', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    // Au menu : 7 (courriel) est refusé, puis Entrée et confirmation.
    const run = runWizard(pack, [], [stateDir, '', '', '', '', '7', '', 'OUI'], firstRun);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain('se créent au premier lancement, dans le navigateur');
    expect(run.output).toContain('1 à 5 corriger un champ');
    expect(readArgv(pack.log)).not.toContain('--admin-email');
  }, 60_000);

  it('indique à l’écran final où ouvrir Tempo et où relire le code, sans afficher de secret', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const run = runWizard(pack, [], firstRunInputs(stateDir), firstRun);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain('Premier lancement');
    expect(run.output).toContain(`sudo cat '${path.join(stateDir, 'secrets', 'first-run-code.txt')}'`);
    // La relance du parcours par défaut ne porte aucun opt-in.
    expect(run.output).toMatch(/sudo '([^']+)' --assistant --state-dir/);
    expect(run.output).not.toContain('TEMPO_WIZARD_ADMIN_SETUP=');
  }, 60_000);

  it('relance une instance dont l’état ne porte aucune identité d’administrateur', () => {
    const pack = fakePack();
    const stateDir = tempDir('tempo-wizard-existing-');
    mkdirSync(stateDir, { recursive: true });
    const assignments = initArguments({ organization: 'tempo' })
      .filter((assignment) => !/^admin(Email|FirstName|LastName)=/.test(assignment));
    const created = spawnSync('node', [STATE_VALIDATOR, 'init', path.join(stateDir, 'instance.json'), INSTANCE_ID, ...assignments, 'adminSetup=first-run'], { encoding: 'utf8' });
    expect(created.status, created.stderr).toBe(0);
    // Même sous l'opt-in historique, c'est le mode figé dans l'état qui décide.
    const run = runWizard(pack, ['--state-dir', stateDir], ['', 'OUI']);
    expect(run.exit, run.output.slice(-800)).toBe(0);
    expect(run.output).toContain('relance d\'une instance existante');
    expect(run.output).toContain('créé au premier lancement, dans le navigateur');
    const argv = readArgv(pack.log);
    expect(argv).not.toContain('--first-run-setup');
    expect(argv).not.toContain('--admin-email');
    expect(argv[argv.indexOf('--state-dir') + 1]).toBe(stateDir);
  }, 60_000);

  it('refuse une valeur inconnue du mode de création du compte, sans jamais appeler l’installateur', () => {
    const pack = fakePack();
    const stateDir = path.join(tempDir('tempo-wizard-state-'), 'instance');
    const run = runWizard(pack, [], firstRunInputs(stateDir), { TEMPO_WIZARD_ADMIN_SETUP: 'les-deux' });
    expect(run.exit).not.toBe(0);
    expect(run.output).toContain('TEMPO_WIZARD_ADMIN_SETUP');
    expect(existsSync(pack.log)).toBe(false);
  }, 60_000);
});
