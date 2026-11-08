import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import https from 'node:https';
import { tmpdir } from 'node:os';
import tls from 'node:tls';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Harnais d'intégration du pack Linux : pré-vol, fixture PostgreSQL jetable,
// migrations et bornes réelles des rôles, sur les VRAIS fichiers du pack.
//
// Opt-in uniquement, sur une machine qui possède Docker :
//
//   RUN_LINUX_DOCKER_TESTS=1 TEMPO_TEST_IMAGE=<image construite> \
//     pnpm exec vitest run tests/integration/linux-deployment-package.test.ts
//
// Portée de ce lot : fixture, rôles, migrations et garde de cible du produit.
// L'installation réelle, la première connexion (hôte et DEV partagé), la relance
// sans rotation, la recréation des containers avec persistance et la
// sauvegarde/restauration effective des trois bases et des uploads, PUIS la
// vraie mise à jour et le vrai retour arrière ONT ÉTÉ exercés par root sur une
// vraie machine Linux (reçus LINUX-CYCLE17-state.json, puis LINUX-CYCLE19-state.json
// et LINUX-CYCLE19-UPDATE-ROLLBACK-PROOF.json : six scénarios passés, SQL
// streaming \gexec réellement exécuté, 72 migrations et checksums par base,
// zéro port publié, persistance égale, image de retour exacte).
// Provenance à conserver : ces exécutions sont celles de ROOT sur sa machine,
// jamais celles de l'agent, qui n'a lancé ni Docker ni SSH. Ce harnais les
// rejoue et ne les déclare jamais verts de son propre chef sans opt-in. Les
// trois rôles restent des runtimes dev sur *_test : rien ici ne simule ni
// n'exerce les modes runtime prod ou staging sur des bases interdites.
//
// Aucune ressource n'est créée à l'importation du module : sans opt-in, ce
// fichier ne touche ni disque, ni réseau, ni Docker.
const ENABLED = process.env.RUN_LINUX_DOCKER_TESTS === '1';
const TEST_IMAGE = process.env.TEMPO_TEST_IMAGE ?? '';

// Parcours séparé et explicitement autorisé : appelle l'archive et les vrais
// scripts d'exploitation. Aucun faux installateur ni reproduction du bootstrap.
// Les trois rôles logiques restent des runtimes dev sur *_test ; ce profil ne
// prétend pas valider les modes runtime prod/staging sur des bases interdites.
const INSTALL_ENABLED = process.env.RUN_LINUX_INSTALL_TESTS === '1';

// Double opt-in du cycle conduit par l'assistant : l'installateur réel reste
// celui de l'archive, seul le PILOTAGE change (terminal au lieu de CLI).
const INSTALL_VIA_WIZARD = INSTALL_ENABLED && process.env.TEMPO_INSTALL_USE_WIZARD === '1';
// Le menu et le fichier autonome doivent être éprouvés sur le même cycle réel,
// sans remplacer le backend ni modifier l'archive après ses empreintes.
const INSTALL_VIA_MENU = INSTALL_VIA_WIZARD && process.env.TEMPO_INSTALL_USE_MENU === '1';
const INSTALL_SINGLE_FILE = process.env.TEMPO_INSTALL_SINGLE_FILE ?? '';

function updateChildEnvironment(base: NodeJS.ProcessEnv, instance: string, candidate: string): NodeJS.ProcessEnv {
  return {
    ...base,
    TEMPO_ALLOW_DISPOSABLE_TEST: '1',
    RUN_LINUX_UPDATE_TESTS: '1',
    TEMPO_UPDATE_TEST_STATE: instance,
    TEMPO_UPDATE_TEST_PACKAGE: candidate,
    RUN_LINUX_DOCKER_TESTS: '0',
    RUN_LINUX_BROWSER_TESTS: '0',
    RUN_LINUX_INSTALL_TESTS: '0',
    TEMPO_INSTALL_UPDATE_PACKAGE: '',
    TEMPO_INSTALL_PACK_ROOT: '',
  };
}

/** Appliqué avant toute borne de taille : aucune fin de secret tronqué ne fuit. */
function publicInstallDiagnostic(raw: string, secrets: string[]): string {
  let text = raw.replace(/\u001b\[[0-9;]*m/g, '');
  const values = [...new Set(secrets.filter((value) => value.length >= 4)
    .flatMap((value) => [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]))]
    .sort((left, right) => right.length - left.length);
  for (const value of values) text = text.split(value).join('[secret supprimé]');
  text = text.replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, '[URL PostgreSQL supprimée]');
  text = text.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=.~-]+/gi, '[autorisation supprimée]');
  text = text.replace(/(["']?(?:set-cookie|cookie|authorization|password|passwordHash|token|secret)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]*)/gi, '$1[supprimé]');
  return text.slice(-16_384);
}

const ROOT = path.resolve(__dirname, '../..');
const PACK = path.join(ROOT, 'deploy', 'linux');
const COMPOSE_FILE = path.join(PACK, 'compose', 'docker-compose.test.yml');
const COMMON_SH = path.join(PACK, 'lib', 'common.sh');
const MIGRATIONS_DIR = path.join(ROOT, 'prisma', 'migrations');

// ── Terminal réel pour le pilotage de l'assistant ─────────────────────────────
// Utilisé uniquement par le cycle d'installation, sous double opt-in
// (RUN_LINUX_INSTALL_TESTS=1 et TEMPO_INSTALL_USE_WIZARD=1). Rien ici ne
// s'exécute à l'importation du module : ce ne sont qu'une chaîne et une
// fonction. Python 3 stdlib seulement, aucun paquet, aucun réseau.
//
// Mêmes règles que le pilote unitaire, pour les mêmes raisons :
//  • EOF, fin normale, signal et vrai délai dépassé sont quatre issues
//    distinctes ; la fermeture du terminal n'est jamais un délai, et un SIGKILL
//    n'est envoyé qu'après dépassement réel, sur le seul groupe possédé ;
//  • l'environnement de l'enfant passe par l'option env de spawnSync, jamais
//    par argv : la spec stdin ne porte que commande, réponses et minuteries.
const WIZARD_PTY_DRIVER = String.raw`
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

signal.signal(signal.SIGALRM, on_alarm)

try:
    spec = json.loads(sys.stdin.read())
except Watchdog:
    emit(None, [], True)

cmd = spec["cmd"]
inputs = list(spec.get("inputs", []))
input_gates = spec.get("waitFor", {})
sent_count = 0
gate_output = b""
timeout = float(spec.get("timeout", 600))
quiet = float(spec.get("quiet", 0.4))
signal.setitimer(signal.ITIMER_REAL, timeout + 30)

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
    global last_activity, gate_output
    try:
        data = os.read(fd, 65536)
    except OSError:
        return None
    if not data:
        return None
    chunks.append(data)
    gate_output += data
    last_activity = time.time()
    return data

def status_of(st):
    if os.WIFSIGNALED(st):
        return -os.WTERMSIG(st)
    if os.WIFEXITED(st):
        return os.WEXITSTATUS(st)
    return -1

def send(line):
    global last_activity, sent_count, gate_output
    payload = line[5:] if line.startswith("@raw:") else line + "\n"
    try:
        os.write(fd, payload.encode("utf-8"))
    except OSError:
        return False
    last_activity = time.time()
    sent_count += 1
    gate_output = b""
    return True

def input_ready():
    marker = input_gates.get(str(sent_count))
    return marker is None or marker.encode("utf-8") in gate_output

def reap(until):
    # waitpid reste non bloquant : un statut qui ne vient pas est traité comme
    # un dépassement, jamais comme une attente sans fin.
    while time.time() < until:
        try:
            done, st = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            return 0
        if done:
            return status_of(st)
        time.sleep(0.05)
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
        time.sleep(0.05)
    return not group_alive()

try:
    while True:
        remaining = deadline - time.time()
        if remaining <= 0:
            timed_out = True
            break
        readable, _, _ = select.select([fd], [], [], min(0.2, remaining))
        if readable:
            if drain() is None:
                if not inputs or not input_ready():
                    break
                if time.time() - last_activity > quiet and not send(inputs.pop(0)):
                    break
            continue
        if inputs and input_ready() and (time.time() - last_activity) > quiet:
            if not send(inputs.pop(0)):
                break
            continue
        if not inputs:
            polled = reap(time.time() + 0.2)
            if polled is not None:
                exit_code = polled
                break
except Watchdog:
    timed_out = True
    exit_code = None

if exit_code is None:
    # Terminal fermé ou délai échu : on attend le statut RÉEL. Une fin normale
    # n'est jamais interrompue ; seul un dépassement avéré arrête le groupe.
    if not timed_out:
        exit_code = reap(deadline)
    if exit_code is None:
        timed_out = True

group_clean = True
if timed_out:
    # Le meneur peut être MORT alors qu'un descendant du groupe — créé par
    # pty.fork, donc sous notre seule responsabilité — ignore TERM et HUP.
    # Frapper le meneur ne suffit pas : on frappe le groupe, on ramène le
    # meneur, puis on attend que le groupe se vide, SIGKILL en dernier recours.
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        pass
    if exit_code is None:
        exit_code = reap(time.time() + 5)
    group_clean = drain_group(time.time() + 5)
    if not group_clean:
        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            pass
        if exit_code is None:
            exit_code = reap(time.time() + 5)
        group_clean = drain_group(time.time() + 10)
    if exit_code is None:
        exit_code = -int(signal.SIGKILL)

while True:
    readable, _, _ = select.select([fd], [], [], 0.2)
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

/** Invocation du pilote, séparée de son exécution pour être vérifiable. */
export function wizardPtyInvocation(spec: { cmd: string[]; inputs: string[]; timeout?: number; quiet?: number; waitFor?: Record<number, string> }, env: NodeJS.ProcessEnv) {
  return {
    command: 'python3',
    args: ['-c', WIZARD_PTY_DRIVER],
    input: JSON.stringify(spec),
    env,
  };
}

/** Résultat d'un passage en pseudo-terminal ; `exit` nul = statut non obtenu. */
type PtyRun = { exit: number | null; output: string; timedOut: boolean; pending: number; pgid: number | null; groupClean: boolean };

// Une erreur technique survient avant recordDiagnostic et ne connaît donc pas
// encore les secrets de l'instance. Elle ne doit reprendre ni stdout/stderr,
// ni la commande, ni le message brut d'une exception du processus.
function decodeWizardPtyResult(result: {
  error?: Error;
  status: number | null;
  stdout: string;
  stderr: string;
}, allowTimeout = false): PtyRun {
  if (result.error) throw new Error('harnais PTY interrompu avant obtention du résultat');
  if (result.status !== 0) throw new Error(`harnais PTY en échec (statut ${result.status ?? 'signal'})`);
  const line = result.stdout.trim().split('\n').filter(Boolean).pop() ?? '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error('sortie PTY illisible : résultat JSON absent ou invalide');
  }
  if (typeof parsed !== 'object' || parsed === null
    || !('exit' in parsed) || !(parsed.exit === null || Number.isInteger(parsed.exit))
    || !('output' in parsed) || typeof parsed.output !== 'string'
    || !('timedOut' in parsed) || typeof parsed.timedOut !== 'boolean'
    || !('pending' in parsed) || !Number.isInteger(parsed.pending)
    || !('pgid' in parsed) || !(parsed.pgid === null || Number.isInteger(parsed.pgid))
    || !('groupClean' in parsed) || typeof parsed.groupClean !== 'boolean') {
    throw new Error('sortie PTY illisible : résultat incomplet');
  }
  const run = parsed as PtyRun;
  if (run.timedOut && !allowTimeout) {
    throw new Error(`délai PTY dépassé (sortie ${run.exit ?? 'non obtenue'}, groupe nettoyé : ${run.groupClean})`);
  }
  return run;
}

/** Lance `command` dans un vrai pseudo-terminal et rend sa sortie complète. */
function runInPty(
  command: string[],
  options: { inputs: string[]; env?: NodeJS.ProcessEnv; timeout?: number; allowTimeout?: boolean; waitFor?: Record<number, string> },
): PtyRun {
  const probe = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    throw new Error("python3 est requis pour piloter l'assistant en PTY (stdlib uniquement) ; installez-le au lieu de masquer ce cycle.");
  }
  const timeout = options.timeout ?? 1_200;
  const invocation = wizardPtyInvocation(
    { cmd: command, inputs: options.inputs, timeout, waitFor: options.waitFor },
    options.env ?? process.env,
  );
  const result = spawnSync(invocation.command, invocation.args, {
    encoding: 'utf8',
    input: invocation.input,
    env: invocation.env,
    maxBuffer: 128 * 1024 * 1024,
    // Filet dur : un pilote qui s'accrocherait malgré son propre filet ne gèle
    // pas la suite ; le délai est tué et le cycle échoue bruyamment.
    timeout: (timeout + 60) * 1000,
  });
  return decodeWizardPtyResult(result, options.allowTimeout);
}

// ── Invocation de l'harnais enfant update/rollback ────────────────────────────
// Le parent lançait « pnpm exec vitest run <fichier> ». Avant même d'exécuter
// le fichier, pnpm 11 contrôle l'état des dépendances, décide de réinstaller, et
// refuse sans TTY de purger « node_modules » qu'il juge périmé :
// ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY. Or ce « node_modules » est réel et
// volontairement partagé ; le purger détruirait des dépendances réutilisées.
// Aucune variable « CI », aucune confirmation de purge, aucun réseau n'est
// ajouté pour faire passer ce refus : c'est l'invocation qui était mauvaise.
// Lancer le binaire Vitest résolu avec le Node courant est direct, sans
// gestionnaire, sans installation et sans écriture.
const UPDATE_TEST_FILE = path.join(ROOT, 'tests/integration/linux-update-rollback.test.ts');
const requireFromRepository = createRequire(path.join(ROOT, 'noop.js'));

/** Binaire Vitest de la dépendance réellement installée dans ce dépôt. */
function resolveVitestCli(): string {
  const manifest = requireFromRepository.resolve('vitest/package.json');
  const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { bin?: string | Record<string, string> };
  const entry = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.vitest;
  if (!entry) throw new Error('La dépendance Vitest installée n’expose aucun binaire « vitest ».');
  const cli = path.resolve(path.dirname(manifest), entry);
  if (!existsSync(cli)) throw new Error(`Binaire Vitest résolu mais absent : ${cli}`);
  return cli;
}

// Résolu à la demande, jamais à l'importation du module : sans opt-in, ce
// fichier ne touche ni disque ni réseau.
let resolvedVitestCli = '';
function vitestCliPath(): string {
  if (!resolvedVitestCli) resolvedVitestCli = resolveVitestCli();
  return resolvedVitestCli;
}

/**
 * Commande enfant exacte : le Node qui exécute déjà le parent, la CLI Vitest
 * résolue ci-dessus, et un unique fichier. Aucun gestionnaire de paquets, donc
 * aucune réinstallation, aucune purge, aucun réseau.
 */
function updateChildInvocation(cli: string, testFile: string): { command: string; args: string[] } {
  if (!path.isAbsolute(testFile) || path.basename(testFile) !== 'linux-update-rollback.test.ts') {
    throw new Error('L’enfant doit exécuter le harnais update/rollback exact, par son chemin absolu.');
  }
  if (!path.isAbsolute(cli)) throw new Error('La CLI Vitest de l’enfant doit être un chemin absolu résolu.');
  return { command: process.execPath, args: [cli, 'run', testFile] };
}

/** Reconnaissance par la commande attendue, et par elle seule. */
function isUpdateChildInvocation(command: string, args: string[]): boolean {
  if (!resolvedVitestCli) return false;
  const expected = updateChildInvocation(resolvedVitestCli, UPDATE_TEST_FILE);
  return command === expected.command
    && args.length === expected.args.length
    && expected.args.every((value, index) => args[index] === value);
}

const TEST_DATABASES = ['tempo_dev_test', 'tempo_prod_test', 'tempo_staging_test'] as const;

// Assignés dans beforeAll : rien avant l'opt-in.
let workspace = '';
let stateDir = '';
let secretsDir = '';
let ownershipMarker = '';
let project = '';
let devAdminSecret = '';

/**
 * Scénarios d'amorçage. Chacun porte SON organisation ET SON identifiant de
 * compte local : la fixture PostgreSQL est partagée par beforeAll, donc deux
 * scénarios qui partageraient organisation et login verraient le second
 * trouver le compte déjà créé par le premier — et ne provoqueraient plus
 * aucune erreur de provisionnement. C'est exactement le faux positif constaté
 * au huitième run.
 *
 * Aucun scénario n'efface le travail d'un autre : l'intégrité du tenant déjà
 * établi est ré-affirmée à la fin du scénario d'échec.
 */
type Scenario = { organization: string; login: string };

const SCENARIO_OK: Scenario = { organization: 'harnais-dev', login: 'admin' };
const SCENARIO_FAIL: Scenario = { organization: 'harnais-echec', login: 'admin2' };
const SCENARIO_BROWSER: Scenario = { organization: 'harnais-navigateur', login: 'admin3' };
/**
 * Scénario du mode PARTAGÉ. Il porte la MÊME organisation des deux côtés —
 * c'est une exigence du produit, pas une commodité : `provisionDevAccountFromAuthority`
 * refuse d'ouvrir une ligne DEV quand l'origine déclarée par l'hôte diffère de
 * l'organisation d'accueil (`origin_mismatch`). Un slug différent par base
 * rendrait donc la connexion partagée impossible, et le test échouerait pour la
 * bonne raison.
 */
const SCENARIO_SHARED: Scenario = { organization: 'harnais-partage', login: 'admin4' };

// Mot de passe synthétique du scénario navigateur, APRÈS le changement
// volontaire. Uniquement en mémoire : jamais écrit sur disque, jamais dans
// argv, jamais dans une trace ni une capture.
let browserPassword: string | null = null;

// Nom de service servi par le proxy dans le namespace Docker. Aucune publication
// de port : le navigateur de l'hôte joint l'IP privée du conteneur, et la
// résolution de ce nom est limitée AU PROCESSUS du navigateur
// (--host-resolver-rules). Aucun DNS ni fichier hosts de l'hôte n'est modifié.
const BROWSER_HOST = 'tempo.test';
const BROWSER_ORIGIN = `https://${BROWSER_HOST}`;

// Second opt-in, au-dessus de RUN_LINUX_DOCKER_TESTS : le parcours navigateur
// démarre l'application et le proxy, et lance Chrome.
const BROWSER_ENABLED = ENABLED && process.env.RUN_LINUX_BROWSER_TESTS === '1';

// ── Identité PARTAGÉE (hôte + client) ────────────────────────────────────────
// Deux jetons DISTINCTS : la lecture pour le client, l'écriture pour le seul
// hôte. Générés dans beforeAll, derrière la garde d'opt-in — JAMAIS à
// l'importation du module (voir `secretCalls` plus bas). Écrits dans des
// fichiers 0600 du répertoire des secrets, jamais dans argv ni dans une trace.
let identityReadToken = '';
let identityWriteToken = '';
// Personne synthétique du magasin hôte : identité d'emprunt, aucun lien avec
// une personne réelle, aucune donnée métier attachée.
let sharedHumanEmail = '';
let sharedHumanPassword = '';
// Mot de passe choisi par la personne synthétique à sa première connexion sur
// l'hôte (changement obligatoire). En mémoire seulement.
let sharedHumanChosenPassword = '';
// Mot de passe du compte admin DEV dédié, APRÈS son changement volontaire en
// mode partagé. En mémoire seulement.
let sharedDevAdminPassword = '';
// Port interne de l'autorité dans le namespace partagé (docker-compose.test.yml).
const AUTHORITY_PORT = 3010;
/**
 * Base attendue par le CLIENT d'autorité du produit.
 *
 * `src/server/identity/authority.ts :: rawPost` concatène la valeur configurée
 * avec « /authenticate » ou « /identities/get-status » : la valeur doit donc
 * DÉJÀ porter le préfixe des routes internes. Rendre seulement l'origine
 * (`http://127.0.0.1:3010`) ferait appeler au client `/authenticate`, hors de
 * toute route — le mode partagé tomberait en `IdentityUnavailableError` pendant
 * que des sondes manuelles bien formées, elles, passeraient.
 */
const AUTHORITY_BASE_URL = `http://127.0.0.1:${AUTHORITY_PORT}/api/internal/identity`;

/**
 * Journal d'appels à la source de secrets, observable par les tests.
 *
 * Leçon de la revue : une recherche de chaîne dans le source ne voit pas un
 * appel indirect. Chaque appel enregistre donc l'état de la porte d'opt-in au
 * moment précis où il a lieu ; le test structurel exige qu'aucun appel n'ait
 * précédé l'ouverture de cette porte. Sans opt-in, la porte ne s'ouvre jamais :
 * la moindre génération au niveau import ferait échouer le test.
 */
export const secretCalls: Array<{ bytes: number; afterGate: boolean }> = [];
let secretsGateOpen = false;

function randomToken(bytes: number): string {
  secretCalls.push({ bytes, afterGate: secretsGateOpen });
  const result = spawnSync('openssl', ['rand', '-hex', String(bytes)], { encoding: 'utf8' });
  if (result.status !== 0 || !/^[0-9a-f]+$/.test(result.stdout.trim())) {
    throw new Error(`génération aléatoire impossible (${bytes} octets)`);
  }
  return result.stdout.trim();
}

function base64Key(): string {
  secretCalls.push({ bytes: 32, afterGate: secretsGateOpen });
  const result = spawnSync('bash', ['-c', "openssl rand -base64 32 | tr -d '\\n'"], { encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout.trim()) {
    throw new Error('génération de clé base64 impossible');
  }
  return result.stdout.trim();
}

function decodedLength(value: string): string {
  const result = spawnSync('bash', ['-c', "openssl base64 -d -A | wc -c"], { input: value, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`contrôle de clé impossible : ${result.stderr}`);
  return result.stdout.trim();
}

function lockedRef(section: string): string {
  const lock = readFileSync(path.join(PACK, 'images.lock'), 'utf8');
  let current = '';
  for (const line of lock.split('\n')) {
    const header = /^\[([a-z]+)\]$/.exec(line.trim());
    if (header) current = header[1];
    const ref = /^ref=(\S+)$/.exec(line.trim());
    if (ref && current === section) return ref[1];
  }
  throw new Error(`deploy/linux/images.lock : section [${section}] absente`);
}

// Binaire docker utilisé par le harnais. Remplaçable pour exercer, SANS Docker,
// la contract de transmission des variables (voir le test du client factice).
let dockerBin = 'docker';

function compose(args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}) {
  const result = spawnSync(
    dockerBin,
    ['compose', '--project-directory', stateDir, '--env-file', path.join(stateDir, 'compose.env'),
      '-f', COMPOSE_FILE, ...args],
    { encoding: 'utf8', input: options.input, maxBuffer: 64 * 1024 * 1024, env: options.env },
  );
  return { ok: result.status === 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '', status: result.status ?? 1 };
}

/**
 * Variables que le harnais doit faire traverser l'hôte JUSQU'AU CONTENEUR.
 *
 * Leçon du run réel : `spawnSync(..., { env })` configure l'environnement du
 * processus `docker compose` côté hôte, qui n'est PAS hérité par le conteneur.
 * Sans `-e NOM`, le script du conteneur ne voit rien et l'amorçage échoue avant
 * toute création de compte (« TEMPO_BOOTSTRAP_ADMIN_PASSWORD absent »).
 *
 * `-e NOM` SANS VALEUR : compose lit NOM dans son propre environnement et
 * l'injecte dans le conteneur. La valeur ne passe donc jamais par argv — ni
 * historique shell, ni journaux d'audit de l'hôte.
 */
const CONTAINER_ENV_NAMES = [
  'TEMPO_BOOTSTRAP_ADMIN_PASSWORD',
  'TEMPO_PROBE_ORGANIZATION',
  'TEMPO_PROBE_CURRENT_PASSWORD',
  'TEMPO_PROBE_NEW_PASSWORD',
  'TEMPO_DEV_ADMIN_LOGIN',
  'TEMPO_DEV_ADMIN_ORG',
  'TEMPO_PROBE_SHARED_EMAIL',
  'TEMPO_PROBE_SHARED_PASSWORD',
] as const;

/** Construit la commande `compose run` et l'environnement du processus hôte.
 *  Séparé de l'exécution pour que la transmission soit testable sans Docker. */
export function appRunArgs(
  script: string,
  scriptArgs: string[],
  values: Record<string, string>,
  service: 'tempo-dev-test' | 'tempo-authority-test' = 'tempo-dev-test',
): { args: string[]; env: NodeJS.ProcessEnv } {
  const forwarded: string[] = [];
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  for (const name of CONTAINER_ENV_NAMES) {
    const value = values[name];
    if (value === undefined) continue;
    env[name] = value;
    forwarded.push('-e', name);
  }
  const args = [
    'run', '--rm', '--no-deps', ...forwarded, '--entrypoint', 'sh', service, '-c',
    `node --import tsx deploy/linux/bootstrap/${script} ${scriptArgs.join(' ')}`,
  ];
  return { args, env: env as NodeJS.ProcessEnv };
}

/** Exécute un script du pack dans le conteneur applicatif, avec la traversée
 *  explicite des variables. Aucun nom de variable porteur de secret n'est
 *  collé dans argv : seuls les NOMS sont relayés par « -e NOM ». */
function runInApp(
  script: string,
  scriptArgs: string[],
  values: Record<string, string> = {},
  service: 'tempo-dev-test' | 'tempo-authority-test' = 'tempo-dev-test',
) {
  const built = appRunArgs(script, scriptArgs, values, service);
  return compose(built.args, { env: built.env });
}

/** Dernière ligne JSON d'une sortie : les sondes impriment un objet unique,
 *  mais le conteneur peut précéder des lignes de démarrage. */
function lastJsonLine(stdout: string): Record<string, unknown> {
  const line = stdout.trim().split('\n').filter(Boolean).pop() ?? '';
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new Error(`sortie de sonde illisible : ${line.slice(0, 200)}`);
  }
}

/** Exécute un SCRIPT VERSIONNÉ DU PRODUIT (répertoire scripts/) dans un
 *  conteneur donné. Rien n'est réimplémenté côté harnais : c'est le code livré
 *  qui est exercé, avec ses propres gardes. */
function runProductScript(
  script: string,
  scriptArgs: string[],
  service: 'tempo-dev-test' | 'tempo-authority-test',
) {
  return compose([
    'run', '--rm', '--no-deps', '--entrypoint', 'sh', service, '-c',
    `node --import tsx scripts/${script} ${scriptArgs.join(' ')}`,
  ]);
}

/** Les trois valeurs qui définissent l'identité d'un scénario. Elles doivent
 *  rester cohérentes entre l'amorçage et la sonde, sinon la sonde observerait
 *  un autre tenant que celui qui vient d'être créé. */
function scenarioEnv(scenario: Scenario): Record<string, string> {
  return {
    TEMPO_PROBE_ORGANIZATION: scenario.organization,
    TEMPO_DEV_ADMIN_LOGIN: scenario.login,
    TEMPO_DEV_ADMIN_ORG: scenario.organization,
  };
}

function bootstrapArgsFor(scenario: Scenario): string[] {
  return [
    '--environment', 'dev',
    '--organization', scenario.organization,
    '--admin-email', `dev-admin@${scenario.organization}.lan`,
    '--admin-first-name', 'Admin',
    '--admin-last-name', 'Harnais',
  ];
}

function bootstrapScenario(scenario: Scenario, extra: Record<string, string> = {}) {
  return runInApp('bootstrap-tenant.ts', bootstrapArgsFor(scenario), {
    ...scenarioEnv(scenario),
    TEMPO_BOOTSTRAP_ADMIN_PASSWORD: randomToken(16),
    ...extra,
  });
}

type DevUser = {
  id: string; email: string; role: string; status: string; isSuperAdmin: boolean;
  identitySource: string; identitySubjectId: string | null; mustChangePassword: boolean;
  deleted: boolean; hash: string | null; sessions: number;
};

type DevSnapshot = {
  organization: { id: string; slug: string };
  login: string;
  users: DevUser[];
  superAdmins: string[];
};

function snapshotScenario(scenario: Scenario): DevSnapshot {
  const result = runInApp('probe-dev-admin.ts', ['--mode', 'snapshot'], scenarioEnv(scenario));
  expect(result.status, `snapshot ${scenario.organization} : ${sanitized(result.stderr)}`).toBe(0);
  return JSON.parse(result.stdout.trim().split('\n').pop() ?? '{}') as DevSnapshot;
}

// ── Mode PARTAGÉ : helpers de fixture et d'état ──────────────────────────────

/**
 * Rend un texte sûr pour un message d'échec.
 *
 * Une sortie de conteneur peut porter une valeur reprise de l'environnement.
 * Toute valeur secrète connue est donc masquée avant d'atteindre un message, et
 * le texte est tronqué : un échec doit rester lisible sans devenir un vidage.
 */
function sanitized(text: string): string {
  let out = text ?? '';
  for (const value of [
    identityReadToken, identityWriteToken, sharedHumanPassword,
    sharedHumanChosenPassword, sharedDevAdminPassword, devAdminSecret,
  ]) {
    if (value.length > 0) out = out.replaceAll(value, '(masqué)');
  }
  return out.slice(0, 400);
}

/** Amorçage du tenant de l'HÔTE, par le VRAI script du pack. */
function bootstrapHostTenant(scenario: Scenario, adminPassword: string) {
  return runInApp('bootstrap-tenant.ts', [
    '--environment', 'dev',
    '--organization', scenario.organization,
    '--admin-email', sharedHumanEmail,
    '--admin-first-name', 'Partage',
    '--admin-last-name', 'Harnais',
  ], {
    TEMPO_PROBE_ORGANIZATION: scenario.organization,
    TEMPO_DEV_ADMIN_LOGIN: scenario.login,
    TEMPO_DEV_ADMIN_ORG: scenario.organization,
    TEMPO_BOOTSTRAP_ADMIN_PASSWORD: adminPassword,
  }, 'tempo-authority-test');
}

type HostStore = {
  humanExists: boolean; humanActive: boolean; linkedToSubject: boolean;
  sourceIsShared: boolean; subjectActive: boolean; subjectEmailMatches: boolean;
  originSlugMatches: boolean; humanNotSuperAdmin: boolean;
  noPrivilegedHumans: boolean; noPrivilegedActors: boolean;
  userHash: string | null; subjectHash: string | null; hashesAligned: boolean;
  subjectVersion: number; sessions: number; mustChangePassword: boolean;
};

/** État du magasin de l'hôte, lu par la sonde du pack (aucune empreinte ne sort). */
function hostStoreSnapshot(scenario: Scenario): HostStore {
  const result = runInApp('probe-shared-store.ts', [], {
    TEMPO_PROBE_SHARED_EMAIL: sharedHumanEmail,
    TEMPO_PROBE_ORGANIZATION: scenario.organization,
  }, 'tempo-authority-test');
  expect(result.status, `sonde du magasin hôte : ${sanitized(result.stderr)}`).toBe(0);
  return lastJsonLine(result.stdout) as unknown as HostStore;
}

/** Référence d'état du magasin hôte, partagée avec le test navigateur. */
let sharedStoreBaseline: HostStore | null = null;

function composeOk(args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const result = compose(args, options);
  if (!result.ok) throw new Error(`docker compose ${args.join(' ')} : ${sanitized(result.stderr)}`);
  return result.stdout;
}

// Sonde d'état : la MÊME fonction que l'installateur.
function healthOf(service: string): string {
  const script = `
    set -euo pipefail
    source '${COMMON_SH}'
    compose() { docker compose --project-directory '${stateDir}' --env-file '${stateDir}/compose.env' -f '${COMPOSE_FILE}' "$@"; }
    health_of "$1"
  `;
  return spawnSync('bash', ['-c', script, 'harness', service], { encoding: 'utf8' }).stdout.trim();
}

function waitForHealthy(service: string, seconds: number): string {
  const deadline = Date.now() + seconds * 1000;
  let last = 'absent';
  while (Date.now() < deadline) {
    last = healthOf(service);
    if (last === 'healthy' || last === 'unhealthy') return last;
    spawnSync('sleep', ['2']);
  }
  return last;
}

/** IP privée du namespace partagé : c'est celle du conteneur postgres, que tout
 *  le reste partage par « network_mode: service:postgres ». Aucun port publié. */
function privateIp(): string {
  const containerId = composeOk(['ps', '-q', 'postgres']).trim();
  expect(containerId).toMatch(/^[0-9a-f]{12,64}$/);
  const inspected = spawnSync(dockerBin, ['inspect', '-f',
    '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', containerId], { encoding: 'utf8' });
  expect(inspected.status, inspected.stderr).toBe(0);
  const ip = inspected.stdout.trim();
  expect(ip, 'aucune IP privée pour le namespace de test').toMatch(/^(\d{1,3}\.){3}\d{1,3}$/);
  return ip;
}

/**
 * Requête HTTPS RÉELLE vers le proxy, avec une résolution limitée À CE CLIENT.
 *
 * Défaut constaté à l'exécution : `context.request` de Playwright est un client
 * Node. Il ignore totalement `--host-resolver-rules`, qui n'appartient qu'à
 * Chrome — même lorsqu'il est créé depuis ce contexte — et échouait en
 * `getaddrinfo ENOTFOUND tempo.test`. Ici la résolution est forcée par un
 * `lookup` explicite vers l'IP privée déjà découverte par `docker inspect`.
 *
 * Ce que la preuve garde : Host et SNI restent « tempo.test », le TLS est celui
 * du proxy, et rien n'est ajouté à l'hôte (ni DNS, ni /etc/hosts, ni port
 * publié, ni tunnel, ni service d'écoute). rejectUnauthorized est désactivé
 * parce que le certificat vient de l'autorité interne de Caddy : ce test ne
 * valide PAS la confiance de l'OS dans cette autorité.
 */
function fetchThroughPrivateIp(
  ip: string,
  requestPath: string,
  headers: Record<string, string> = {},
  port = 443,
  method: 'GET' | 'POST' = 'GET',
): Promise<{ status: number; headers: NodeJS.Dict<string | string[]> }> {
  return new Promise((resolve, reject) => {
    // Node appelle le lookup soit (host, options, callback), soit (host,
    // callback), et attend soit une adresse seule, soit un tableau quand
    // options.all est vrai. Les deux formes sont prises en charge : la
    // méconnaître donnait « Invalid IP address: undefined ».
    type LookupCallback = (err: Error | null, address: string | Array<{ address: string; family: number }>, family?: number) => void;
    const lookup = (_hostname: string, options: unknown, callback?: LookupCallback) => {
      const done = typeof options === 'function' ? (options as LookupCallback) : callback;
      if (!done) return;
      const wantsAll = typeof options === 'object' && options !== null
        && (options as { all?: boolean }).all === true;
      done(null, wantsAll ? [{ address: ip, family: 4 }] : ip, 4);
    };
    const request = https.request(
      {
        host: BROWSER_HOST,
        port,
        path: requestPath,
        method,
        servername: BROWSER_HOST,
        lookup: lookup as NonNullable<https.RequestOptions['lookup']>,
        rejectUnauthorized: false,
        headers: { host: BROWSER_HOST, ...headers },
        timeout: 20_000,
      },
      (response) => {
        response.resume();
        response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers }));
      },
    );
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error(`délai dépassé sur ${requestPath}`)));
    request.end();
  });
}

/**
 * Attend un VRAI endpoint HTTPS prêt, et non la seule santé du conteneur
 * applicatif : Caddy peut être démarré sans que son certificat interne soit
 * émis, auquel cas le handshake échoue avant toute requête.
 *
 * Borné, et l'erreur rendue est assainie : seul le code d'erreur Node est
 * conservé (aucun en-tête, aucun corps, aucun secret). Un échec de certificat
 * persistant reste un échec — il n'est jamais converti en succès ni remplacé
 * par une vérification statique.
 */
async function waitForHttpsReady(ip: string, requestPath: string, seconds: number): Promise<string> {
  const deadline = Date.now() + seconds * 1000;
  let last = 'aucune tentative';
  while (Date.now() < deadline) {
    try {
      const response = await fetchThroughPrivateIp(ip, requestPath);
      last = `HTTP ${response.status}`;
      if (response.status > 0) return last;
    } catch (error) {
      const code = error instanceof Error
        ? (typeof (error as Error & { code?: unknown }).code === 'string' ? (error as Error & { code: string }).code : error.message)
        : String(error);
      // Les messages Node peuvent porter l'hôte demandé : on ne garde que le
      // code, jamais une valeur libre.
      last = /^[A-Z_]{3,40}$/.test(code) ? code : 'erreur de transport';
    }
    spawnSync('sleep', ['2']);
  }
  return last;
}

/**
 * Aligne l'environnement du SERVEUR long-vivant sur le scénario exercé.
 *
 * Le piège : `compose run -e NOM` ne concerne que le conteneur éphémère de la
 * commande. Le processus applicatif, lui, lit `env.dev.test` au démarrage. Lancer
 * le serveur avec le login d'un autre scénario puis se connecter avec celui du
 * scénario navigateur ne prouverait rien sur le compte réellement configuré.
 *
 * Seuls le login, l'organisation et l'organisation d'ouverture sont réécrits :
 * les secrets, clés et mots de passe déjà en place sont conservés à l'octet.
 */
function alignDevServerEnv(scenario: Scenario): void {
  const file = path.join(secretsDir, 'env.dev.test');
  const kept = readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');
  const replaced = new Map<string, string>([
    ['TEMPO_DEV_ADMIN_LOGIN', scenario.login],
    ['TEMPO_DEV_ADMIN_ORG', scenario.organization],
    ['TEMPO_DEV_SELF_PROVISION_ORG', scenario.organization],
  ]);
  const seen = new Set<string>();
  const lines = kept.map((line) => {
    const key = line.split('=')[0];
    if (!replaced.has(key)) return line;
    seen.add(key);
    return `${key}=${replaced.get(key)}`;
  });
  // Une clé absente serait un fichier tronqué : on l'ajoute plutôt que de
  // laisser le serveur démarrer avec une configuration incomplète.
  for (const [key, value] of replaced) {
    if (!seen.has(key)) lines.push(`${key}=${value}`);
  }
  writeSecret('env.dev.test', lines);
}

/**
 * Bascule le SERVEUR DEV en client de l'autorité partagée.
 *
 * Le parcours local est conservé : cette bascule n'intervient qu'après lui, et
 * elle réécrit le fichier d'environnement du processus long-vivant (même piège
 * que `alignDevServerEnv` : `compose run -e` ne configure pas le serveur).
 *
 * Le client ne reçoit QUE le jeton de lecture. Le jeton d'écriture n'est jamais
 * écrit dans ce fichier : le test le vérifie explicitement, car un client qui
 * le détiendrait rendrait toute la preuve sans objet.
 */
function alignDevServerToSharedAuthority(): void {
  const file = path.join(secretsDir, 'env.dev.test');
  const replaced = new Map<string, string>([
    ['TEMPO_IDENTITY_AUTHORITY', 'shared'],
    ['TEMPO_IDENTITY_AUTHORITY_HOST', '0'],
    // L'URL de l'autorité est une cible interne : loopback, jamais un nom qui
    // dépendrait du DNS de l'hôte.
    ['TEMPO_IDENTITY_AUTHORITY_URL', AUTHORITY_BASE_URL],
    ['TEMPO_IDENTITY_AUTHORITY_TOKEN', identityReadToken],
  ]);
  // Le jeton d'écriture est RETIRÉ s'il s'y trouvait : sa simple présence
  // invaliderait la séparation des rôles.
  const dropped = new Set(['TEMPO_IDENTITY_HOST_TOKEN']);
  const seen = new Set<string>();
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '' && !dropped.has(line.split('=')[0]))
    .map((line) => {
      const key = line.split('=')[0];
      if (!replaced.has(key)) return line;
      seen.add(key);
      return `${key}=${replaced.get(key)}`;
    });
  for (const [key, value] of replaced) {
    if (!seen.has(key)) lines.push(`${key}=${value}`);
  }
  writeSecret('env.dev.test', lines);
}

/**
 * Aligne le SERVEUR HÔTE sur le scénario partagé : même organisation que le
 * client (condition du rattachement d'origine), origine publique HTTPS et cookie
 * de session propre à ce processus.
 *
 * Sans APP_BASE_URL en HTTPS public, `secureAuthCookie()` retombe sur l'exception
 * « développement HTTP sur loopback » et le cookie de session de l'hôte ne
 * serait plus Secure : la connexion hôte ne prouverait plus la même chose que la
 * connexion client.
 */
function alignAuthorityServerEnv(scenario: Scenario): void {
  const file = path.join(secretsDir, 'env.authority.test');
  const replaced = new Map<string, string>([
    ['APP_BASE_URL', BROWSER_ORIGIN],
    ['TEMPO_DEV_ADMIN_ORG', scenario.organization],
    ['TEMPO_DEV_SELF_PROVISION_ORG', scenario.organization],
  ]);
  const seen = new Set<string>();
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const key = line.split('=')[0];
      if (!replaced.has(key)) return line;
      seen.add(key);
      return `${key}=${replaced.get(key)}`;
    });
  for (const [key, value] of replaced) {
    if (!seen.has(key)) lines.push(`${key}=${value}`);
  }
  writeSecret('env.authority.test', lines);
}

function psql(role: string, database: string, statement: string) {
  return compose(['exec', '-T', 'postgres', 'psql', '-X', '-w', '-U', role, '-d', database,
    '-v', 'ON_ERROR_STOP=1', '-tA', '-c', statement]);
}

function psqlOk(role: string, database: string, statement: string): string {
  const result = psql(role, database, statement);
  if (!result.ok) throw new Error(`psql ${role}@${database} : ${result.stderr}`);
  return result.stdout.trim();
}

/** Migrations attendues, lues dans le dépôt : nom et empreinte sha256 du SQL. */
function expectedMigrations(): Map<string, string> {
  const entries = new Map<string, string>();
  for (const name of readdirSync(MIGRATIONS_DIR).sort()) {
    const file = path.join(MIGRATIONS_DIR, name, 'migration.sql');
    if (!existsSync(file)) continue;
    entries.set(name, createHash('sha256').update(readFileSync(file)).digest('hex'));
  }
  if (entries.size === 0) throw new Error(`aucune migration trouvée dans ${MIGRATIONS_DIR}`);
  return entries;
}

function writeSecret(name: string, lines: string[]): void {
  const file = path.join(secretsDir, name);
  writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
  // Les secrets restent 0600 ; seuls les fichiers NON sensibles montés dans un
  // conteneur sont lisibles par le monde.
  if ((statSync(file).mode & 0o077) !== 0) throw new Error(`${name} : permissions trop ouvertes sur un secret`);
}

describe.skipIf(!ENABLED)('pack Linux — pré-vol, fixture PostgreSQL et migrations', () => {
  beforeAll(() => {
    expect(TEST_IMAGE, 'TEMPO_TEST_IMAGE requis : image construite par le pack').toMatch(/\S/);
    expect(existsSync(COMPOSE_FILE)).toBe(true);

    // La porte d'opt-in est ouverte ICI, pas à l'importation : tout appel à la
    // source de secrets antérieur à cette ligne est une régression (le test
    // structurel du bas de fichier le vérifie par le comportement observé).
    secretsGateOpen = true;

    identityReadToken = randomToken(24);
    identityWriteToken = randomToken(24);
    sharedHumanEmail = `partage@${SCENARIO_SHARED.organization}.lan`;
    sharedHumanPassword = `Harnais!${randomToken(12)}`;
    sharedHumanChosenPassword = `Choisi!${randomToken(12)}`;
    sharedDevAdminPassword = `Dedie!${randomToken(12)}`;

    workspace = path.join(tmpdir(), `tempo-linux-itest-${randomToken(6)}`);
    stateDir = path.join(workspace, 'state');
    secretsDir = path.join(stateDir, 'secrets');
    ownershipMarker = path.join(workspace, 'owned-project');
    // Projet aléatoire : deux exécutions parallèles ne se marchent pas dessus,
    // et aucun nettoyage ne peut viser un namespace prévisible.
    project = `tempo-itest-${randomToken(8)}`;

    mkdirSync(workspace, { recursive: true, mode: 0o700 });
    writeFileSync(ownershipMarker, `${project}\n`, { mode: 0o600 });

    // L'arborescence est créée par la MÊME fonction que l'installateur réel
    // (lib/common.sh :: create_instance_layout). Reproduire cette logique dans
    // le harnais avait précisément masqué le défaut de mode sur l'installateur.
    const layout = spawnSync('bash', ['-c', `
      set -euo pipefail
      source '${COMMON_SH}'
      create_instance_layout "$1"
    `, 'harness', stateDir], { encoding: 'utf8' });
    if (layout.status !== 0) throw new Error(`create_instance_layout : ${layout.stderr}`);

    writeFileSync(path.join(stateDir, 'compose.env'), [
      `TEMPO_TEST_PROJECT_NAME=${project}`,
      `TEMPO_TEST_PREFIX=${project.slice(-8)}`,
      `TEMPO_TEST_VOLUME_PREFIX=${project.replace(/-/g, '_')}`,
      `TEMPO_TEST_IMAGE=${TEST_IMAGE}`,
      `TEMPO_PG_IMAGE=${lockedRef('postgres')}`,
      `TEMPO_CADDY_IMAGE=${lockedRef('caddy')}`,
    ].join('\n'), { mode: 0o600 });

    const operatorKey = randomToken(24);
    const bootstrapKey = randomToken(24);
    const appKey = randomToken(24);
    writeSecret('env.postgres.test', [
      'POSTGRES_DB=postgres',
      'POSTGRES_USER=postgres',
      `POSTGRES_PASSWORD=${randomToken(24)}`,
      'PGDATA=/var/lib/postgresql/data',
      `TEMPO_OPERATOR_PASSWORD=${operatorKey}`,
      `TEMPO_BOOTSTRAP_PASSWORD=${bootstrapKey}`,
      `TEMPO_APP_PASSWORD=${appKey}`,
    ]);

    // Les bases portent le suffixe _test : la garde du produit
    // (src/server/domain/database-target.ts) impose TEMPO_ENV=dev pour ces noms.
    // Rien ici ne vise tempo_prod ou tempo_staging.
    for (const [file, database, port] of [
      ['env.authority.test', 'tempo_prod_test', 3010],
      ['env.dev.test', 'tempo_dev_test', 3011],
      ['env.staging.test', 'tempo_staging_test', 3012],
    ] as const) {
      const nextKey = base64Key();
      expect(decodedLength(nextKey), `clé d'actions server invalide pour ${file}`).toBe('32');
      const lines = [
        'NODE_ENV=production',
        'TEMPO_ENV=dev',
        `PORT=${port}`,
        'HOSTNAME=127.0.0.1',
        `DATABASE_URL=postgresql://tempo_app_test:${appKey}@127.0.0.1:5432/${database}?schema=public&sslmode=disable`,
        // Le processus DEV est servi derrière le proxy HTTPS : l'origine publique
        // doit être celle que le navigateur voit, sinon les contrôles d'origine et
        // le drapeau Secure des cookies seraient affaiblis pour rendre le test
        // plus simple. Les deux autres processus ne sont jamais démarrés ici.
        `APP_BASE_URL=${file === 'env.dev.test' ? BROWSER_ORIGIN : `http://127.0.0.1:${port}`}`,
        `SESSION_COOKIE_NAME=tempo_${port}_session`,
        `SSO_SECRET_KEY=${randomToken(24)}`,
        `MAIL_ACTION_SECRET=${randomToken(24)}`,
        `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY=${nextKey}`,
        'TEMPO_DISABLED_JOBS=*',
        'TEMPO_RESET_ENABLED=0',
        // Le processus « autorité » est le MAGASIN partagé : il est déclaré hôte
        // et détient seul le jeton d'écriture. Les deux autres processus restent
        // en mode local tant que le test d'identité partagée ne les a pas basculés.
        ...(file === 'env.authority.test'
          ? [
            'TEMPO_IDENTITY_AUTHORITY=shared',
            'TEMPO_IDENTITY_AUTHORITY_HOST=1',
            `TEMPO_IDENTITY_AUTHORITY_URL=${AUTHORITY_BASE_URL}`,
            `TEMPO_IDENTITY_AUTHORITY_TOKEN=${identityReadToken}`,
            `TEMPO_IDENTITY_HOST_TOKEN=${identityWriteToken}`,
          ]
          : ['TEMPO_IDENTITY_AUTHORITY=local', 'TEMPO_IDENTITY_AUTHORITY_HOST=0']),
        'UPLOADS_DIR=/app/uploads',
        'LOG_LEVEL=warn',
      ];
      if (file === 'env.dev.test') {
        // Le compte admin local de développement n'existe que sous TEMPO_ENV=dev.
        // Ces quatre valeurs sont celles que l'installateur écrirait dans
        // env.dev ; sans elles, provisionDevLocalAdmin refuserait de s'exécuter.
        // Les scénarios les RECOUVRENT par « -e NOM » : chaque scénario porte sa
        // propre organisation et son propre identifiant.
        devAdminSecret = randomToken(24);
        lines.push(
          `TEMPO_DEV_ADMIN_LOGIN=${SCENARIO_OK.login}`,
          `TEMPO_DEV_ADMIN_PASSWORD=${devAdminSecret}`,
          `TEMPO_DEV_ADMIN_ORG=${SCENARIO_OK.organization}`,
          `TEMPO_DEV_SELF_PROVISION_ORG=${SCENARIO_OK.organization}`,
        );
      }
      writeSecret(file, lines);
    }
    // Le proxy écoute sur le nom de service, à l'intérieur du namespace Docker.
    // Aucun port publié : c'est l'IP privée du conteneur qui sera jointe.
    writeSecret('env.proxy.test', [
      `TEMPO_TEST_SITE_ADDRESS=${BROWSER_HOST}:443`,
      `TEMPO_TEST_PUBLIC_ORIGIN=${BROWSER_ORIGIN}`,
    ]);

    // Fichiers NON sensibles montés en lecture seule : 0644 / 0755.
    spawnSync('install', ['-m', '0644', path.join(PACK, 'compose', 'caddy', 'Caddyfile.test'),
      path.join(stateDir, 'caddy', 'Caddyfile.test')]);
    spawnSync('install', ['-m', '0755', path.join(PACK, 'compose', 'initdb-test', '01-roles-databases.sh'),
      path.join(stateDir, 'initdb-test')]);

    composeOk(['up', '-d', 'postgres']);
    expect(waitForHealthy('postgres', 120), 'PostgreSQL de test jamais devenu sain').toBe('healthy');
  }, 300_000);

  afterAll(() => {
    if (ownershipMarker && existsSync(ownershipMarker)
      && readFileSync(ownershipMarker, 'utf8').trim() === project) {
      compose(['down', '-v', '--remove-orphans']);
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('ne possède et ne détruit que son propre namespace', () => {
    expect(existsSync(ownershipMarker)).toBe(true);
    expect(readFileSync(ownershipMarker, 'utf8').trim()).toBe(project);
    expect(project).toMatch(/^tempo-itest-[0-9a-f]{16}$/);
  });

  it('expose les fichiers montés à l’UID du conteneur, pas seulement au hôte', () => {
    const initdbDir = path.join(stateDir, 'initdb-test');
    const script = path.join(initdbDir, '01-roles-databases.sh');
    expect(statSync(initdbDir).mode & 0o077, 'répertoire d’amorce non traversable par UID 999').not.toBe(0o700);
    expect(statSync(initdbDir).mode & 0o005).toBe(0o005);
    expect(statSync(script).mode & 0o044, 'script d’amorce non lisible').toBe(0o044);
    expect(statSync(path.join(stateDir, 'caddy', 'Caddyfile.test')).mode & 0o044).toBe(0o044);
    expect(statSync(path.join(secretsDir, 'env.postgres.test')).mode & 0o777).toBe(0o600);
  });

  it('crée exactement les trois bases _test et borne les rôles', () => {
    const databases = psqlOk('postgres', 'postgres',
      "SELECT datname FROM pg_database WHERE datname LIKE '%_test' ORDER BY datname;")
      .split('\n').filter(Boolean);
    expect(databases).toEqual([...TEST_DATABASES].sort());

    // Le champ pg_roles s'appelle rolcreaterole (et non rolscreaterole) : une
    // faute de frappe ici faisait échouer la requête, donc passer un contrôle
    // pour une mauvaise raison.
    for (const role of ['tempo_operator_test', 'tempo_app_test']) {
      expect(psqlOk('postgres', 'postgres',
        `SELECT rolcreatedb || '/' || rolsuper || '/' || rolcreaterole || '/' || rolcanlogin FROM pg_roles WHERE rolname = '${role}';`),
      role).toBe('false/false/false/true');
    }
    expect(psqlOk('postgres', 'postgres',
      "SELECT rolcreatedb || '/' || rolsuper || '/' || rolcreaterole FROM pg_roles WHERE rolname = 'tempo_bootstrap_test';"))
      .toBe('true/false/false');
  });

  it('migre chaque base avec le rôle opérateur et vérifie nombre et empreintes', () => {
    const operatorKey = readFileSync(path.join(secretsDir, 'env.postgres.test'), 'utf8')
      .split('\n').find((line) => line.startsWith('TEMPO_OPERATOR_PASSWORD='))?.split('=')[1] ?? '';
    expect(operatorKey).not.toBe('');
    const expected = expectedMigrations();

    for (const database of TEST_DATABASES) {
      // L'URL passe par l'ENVIRONNEMENT du processus docker, jamais par argv :
      // elle porte le mot de passe de l'opérateur.
      const migration = compose(
        ['run', '--rm', '--no-deps', '-e', 'DATABASE_URL', '--entrypoint', 'sh', 'tempo-dev-test',
          '-c', 'pnpm exec prisma migrate deploy'],
        { env: { ...process.env, DATABASE_URL: `postgresql://tempo_operator_test:${operatorKey}@127.0.0.1:5432/${database}?schema=public` } },
      );
      expect(migration.status, `${database} : ${migration.stderr}`).toBe(0);

      const rows = psqlOk('tempo_operator_test', database,
        'SELECT migration_name || \'|\' || checksum FROM public."_prisma_migrations" ORDER BY migration_name;')
        .split('\n').filter(Boolean);
      expect(rows.length, `nombre de migrations appliqué sur ${database}`).toBe(expected.size);
      for (const row of rows) {
        const [name, checksum] = row.split('|');
        expect(expected.get(name), `migration inconnue sur ${database} : ${name}`).toBe(checksum);
      }

      const grants = compose(['exec', '-T', 'postgres', 'psql', '-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1',
        '-U', 'tempo_operator_test', '-d', database,
        '-v', 'operator_role=tempo_operator_test', '-v', 'runtime_role=tempo_app_test',
        '-f', '-'], { input: readFileSync(path.join(PACK, 'sql', 'runtime-grants.sql'), 'utf8') });
      expect(grants.status, `privilèges applicatifs sur ${database} : ${grants.stderr}`).toBe(0);
    }
  }, 600_000);

  it('sépare réellement opérateur et rôle d’exécution', () => {
    const database = 'tempo_prod_test';

    // Ne pas masquer l'absence d'objet : si les migrations n'ont pas porté la
    // table, ce test doit échouer ici, pas plus loin sous la forme trompeuse
    // d'un refus de privilège.
    const tables = Number(psqlOk('tempo_operator_test', database,
      "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'Organization';").trim());
    expect(tables, `public."Organization" absente sur ${database} : migrations non appliquées`).toBe(1);

    // Droits de schéma réellement mesurés. Deux points déjà fautifs ici :
    // has_schema_privilege est une fonction SQL — le ternaire « ? : » de
    // JavaScript n'y existe pas — et les droits d'un schéma sont PROPRES À
    // CHAQUE BASE : interroger postgres répondrait à côté.
    expect(psqlOk('tempo_operator_test', database,
      "SELECT has_schema_privilege('tempo_app_test','public','CREATE')::text || '/' || has_schema_privilege('tempo_app_test','public','USAGE')::text;"))
      .toBe('false/true');

    // Le rôle applicatif peut écrire des lignes. Écriture RÉELLE, bornée et
    // annulée : id et updatedAt sont NOT NULL sans défaut SQL (migration
    // 20260724122840_init), donc fournis ; l'UPDATE et le DELETE ciblent le MÊME
    // identifiant ; chaque RETURNING prouve qu'une — et une seule — ligne est
    // touchée. Le ROLLBACK ne laisse aucune trace, et aucune table de congés
    // n'est touchée : aucun mouvement de solde.
    const probeId = `harnais-${randomToken(8)}`;
    const write = psql('tempo_app_test', database, `
      BEGIN;
      INSERT INTO public."Organization" ("id", "name", "slug", "updatedAt")
        VALUES ('${probeId}', 'harnais-sonde', '${probeId}', now()) RETURNING "id";
      UPDATE public."Organization" SET "name" = 'harnais-sonde-2', "updatedAt" = now()
        WHERE "id" = '${probeId}' RETURNING "id";
      DELETE FROM public."Organization" WHERE "id" = '${probeId}' RETURNING "id";
      ROLLBACK;`);
    expect(write.status, `écriture de lignes refusée au rôle applicatif : ${write.stderr}`).toBe(0);
    const touched = write.stdout.split('\n').map((line) => line.trim()).filter((line) => line === probeId);
    expect(touched.length, `chacune des trois écritures doit toucher exactement 1 ligne : ${write.stdout}`).toBe(3);

    // Rien ne subsiste de la sonde.
    expect(Number(psqlOk('tempo_operator_test', database,
      `SELECT count(*) FROM public."Organization" WHERE "id" = '${probeId}' OR "slug" = '${probeId}';`).trim())).toBe(0);

    // Le DDL reste refusé — et refusé POUR LA BONNE RAISON : une erreur de
    // syntaxe ou une table manquante ne doit pas être comptée comme un refus de
    // privilège.
    const ddl = psql('tempo_app_test', database, 'CREATE TABLE tempo_pivot_test (id int);');
    expect(ddl.status).not.toBe(0);
    expect(`${ddl.stdout}${ddl.stderr}`).toMatch(/permission denied for schema public/i);
    expect(`${ddl.stdout}${ddl.stderr}`).not.toMatch(/syntax error|does not exist/i);
    expect(Number(psqlOk('tempo_operator_test', database,
      "SELECT count(*) FROM pg_tables WHERE tablename = 'tempo_pivot_test';"))).toBe(0);

    // Le rôle d'amorce ne se connecte pas aux bases applicatives.
    const bootstrapConnect = compose(['exec', '-T', 'postgres', 'psql', '-X', '-w', '-U',
      'tempo_bootstrap_test', '-d', database, '-tA', '-c', 'SELECT 1;']);
    expect(bootstrapConnect.status).not.toBe(0);
  });

  it('applique la garde RÉELLE du produit aux cibles de base', () => {
    const check = (url: string, env: string, expectValue: 'accept' | 'reject') => compose(
      ['run', '--rm', '--no-deps', '--entrypoint', 'sh', 'tempo-dev-test', '-c',
        `node --import tsx deploy/linux/bootstrap/check-db-target.ts --url '${url}' --env ${env} --expect ${expectValue}`],
    );

    const SAFE = 'postgresql://u:x@127.0.0.1:5432/tempo_dev_test';
    const REFUSED: Array<[string, string]> = [
      ['postgresql://u:x@127.0.0.1:5432/tempo_prod', 'dev'],
      ['postgresql://u:x@127.0.0.1:5432/tempo_dev_test', 'prod'],
      ['postgresql://u:x@127.0.0.1:5432/tempo_staging', 'dev'],
      ['postgresql://u:x@127.0.0.1:5432/tempo_dev_test', 'staging'],
    ];

    // Le helper rend 0 quand le verdict de la garde correspond à l'attendu :
    // c'est ce code 0, ET le verdict écrit sur la sortie standard, qui font foi.
    const accepted = check(SAFE, 'dev', 'accept');
    expect(accepted.status, accepted.stderr).toBe(0);
    expect(accepted.stdout).toContain('acceptée');

    for (const [url, env] of REFUSED) {
      const refused = check(url, env, 'reject');
      expect(refused.status, `${url} sous ${env} : ${refused.stderr}`).toBe(0);
      expect(refused.stdout, `${url} sous ${env}`).toContain('refusée comme attendu');
    }

    // Contrôles de divergence : sans eux, une exécution cassée (import en
    // échec, erreur arbitraire) produirait un code non nul et serait comptée
    // comme une preuve de refus. Ici le helper doit ÉCHOUER quand le verdict
    // attendu est faux — et le dire.
    const wrongReject = check(SAFE, 'dev', 'reject');
    expect(wrongReject.status).not.toBe(0);
    expect(`${wrongReject.stdout}${wrongReject.stderr}`).toContain('acceptée');

    const wrongAccept = check(REFUSED[0][0], REFUSED[0][1], 'accept');
    expect(wrongAccept.status).not.toBe(0);
    expect(`${wrongAccept.stdout}${wrongAccept.stderr}`).toContain('refusée');
  }, 300_000);

  it('amorce réellement DEV depuis l’image, puis se relance sans rien perdre', () => {
    // LIMITE ASSUMÉE DE CE PROFIL : les processus du harnais tournent sous
    // TEMPO_ENV=dev, seul mode que la garde du produit admet sur des bases
    // *_test. Ce test n'exerce NI le vrai mode prod, NI le vrai mode staging, et
    // ne doit jamais être présenté comme une preuve de ces modes.
    const scenario = SCENARIO_OK;
    const snapshot = () => snapshotScenario(scenario);
    const bootstrap = () => bootstrapScenario(scenario);

    // ── Première installation ────────────────────────────────────────────────
    const first = bootstrap();
    expect(first.status, `première initialisation : ${first.stderr}`).toBe(0);

    const before = snapshot();
    expect(before.organization.slug).toBe(scenario.organization);
    expect(before.login).toBe(scenario.login);

    const dedicated = before.users.filter((user) => user.identitySource === 'dev-local');
    expect(dedicated.length, 'un seul compte admin local attendu').toBe(1);
    expect(dedicated[0].email).toBe(scenario.login);
    expect(dedicated[0].isSuperAdmin).toBe(true);
    expect(dedicated[0].mustChangePassword).toBe(false);
    expect(dedicated[0].identitySubjectId).toBeNull();
    expect(dedicated[0].hash, 'empreinte absente').not.toBeNull();

    // Le compte administrateur humain n'a jamais reçu l'élévation : l'acteur
    // technique est un compte séparé, marqué et sans empreinte.
    const orgAdminEmail = `dev-admin@${scenario.organization}.lan`;
    const orgAdmin = before.users.find((user) => user.email === orgAdminEmail);
    expect(orgAdmin, 'compte administrateur de l’organisation absent').toBeDefined();
    expect(orgAdmin!.role).toBe('ADMIN');
    expect(orgAdmin!.isSuperAdmin, 'le compte humain est devenu super-administrateur').toBe(false);
    expect(before.superAdmins).toEqual([scenario.login]);

    // L'acteur d'amorçage est bien présent, mais révoqué : une seule ligne,
    // jamais recréée à chaque relance, sans empreinte donc sans session possible.
    const actors = before.users.filter((user) => user.identitySource === 'bootstrap-actor');
    expect(actors.length, 'l’acteur technique doit exister, en un seul exemplaire').toBe(1);
    expect(actors[0].isSuperAdmin, 'l’acteur technique est resté privilégié').toBe(false);
    expect(actors[0].hash, 'l’acteur technique est authentifiable par mot de passe').toBeNull();
    expect(actors[0].identitySubjectId, 'l’acteur technique est rattaché au magasin').toBeNull();
    expect(actors[0].deleted, 'l’acteur technique n’a pas été retiré').toBe(true);
    expect(actors[0].sessions).toBe(0);

    // ── Changement volontaire du mot de passe, par le service du produit ─────
    const seeded = runInApp('probe-dev-admin.ts', ['--mode', 'seed-session'], scenarioEnv(scenario));
    expect(seeded.status, `session de test : ${seeded.stderr}`).toBe(0);

    const changed = runInApp('probe-dev-admin.ts', ['--mode', 'change-password'], {
      ...scenarioEnv(scenario),
      TEMPO_PROBE_CURRENT_PASSWORD: devAdminSecret,
      TEMPO_PROBE_NEW_PASSWORD: randomToken(16),
    });
    expect(changed.status, `changement de mot de passe : ${changed.stderr}`).toBe(0);

    const afterChange = snapshot();
    const rotated = afterChange.users.find((user) => user.identitySource === 'dev-local');
    expect(rotated!.hash, 'le changement de mot de passe n’a pas été appliqué').not.toBe(dedicated[0].hash);
    expect(rotated!.sessions, 'la session de test n’a pas été créée').toBe(1);

    // ── Relance : rien ne bouge ──────────────────────────────────────────────
    const again = bootstrap();
    expect(again.status, `relance de l’initialisation : ${again.stderr}`).toBe(0);

    const after = snapshot();
    expect(after.organization.id, 'une seconde organisation a été créée').toBe(before.organization.id);
    expect(after.users.length, 'des comptes ont été dupliqués').toBe(afterChange.users.length);

    const final = after.users.find((user) => user.identitySource === 'dev-local');
    expect(final!.id, 'le compte dédié a été recréé').toBe(rotated!.id);
    // Empreinte conservée ALORS MÊME qu'elle ne correspond plus au secret
    // d'installation : l'exploitant a changé son mot de passe.
    expect(final!.hash, 'la relance a fait pivoter l’empreinte').toBe(rotated!.hash);
    expect(final!.sessions, 'la relance a supprimé les sessions').toBe(1);
    expect(after.superAdmins).toEqual([scenario.login]);
    expect(after.users.find((user) => user.email === orgAdminEmail)?.isSuperAdmin).toBe(false);
  }, 600_000);

  it('ne laisse aucun acteur privilégié quand le provisionnement échoue, et se relance', () => {
    // Scénario PROPRE : organisation et identifiant distincts du test précédent.
    // Partagés, ils feraient trouver le compte déjà créé, provisionDevLocalAdmin
    // ne serait jamais appelé, et « l'échec provoqué » n'échouerait plus.
    const scenario = SCENARIO_FAIL;

    // Provocation ciblée : l'organisation du compte admin local est volontairement
    // fausse. provisionDevLocalAdmin lève alors dev_admin_organization APRÈS que
    // l'organisation et l'administrateur ont été créés, et APRÈS l'élévation de
    // l'acteur — exactement le chemin qui, auparavant, laissait un compte élevé.
    const failed = bootstrapScenario(scenario, { TEMPO_DEV_ADMIN_ORG: 'organisation-inexistante' });
    expect(failed.status, 'le provisionnement aurait dû échouer').not.toBe(0);
    expect(`${failed.stdout}${failed.stderr}`).toMatch(/organisation/i);

    const afterFailure = snapshotScenario(scenario);
    expect(afterFailure.organization.slug, 'l’organisation n’a pas été créée avant l’échec').toBe(scenario.organization);

    // Le compte dédié n'existe pas : l'échec n'a pas half-provisionné le compte.
    expect(afterFailure.users.filter((user) => user.identitySource === 'dev-local')).toHaveLength(0);

    // Un seul acteur technique, révoqué et non authentifiable. C'est l'assertion
    // qui manquait : auparavant, la relance ne le révoquait jamais.
    const actors = afterFailure.users.filter((user) => user.identitySource === 'bootstrap-actor');
    expect(actors.length, 'l’acteur technique doit être unique et persistant').toBe(1);
    expect(actors[0].isSuperAdmin, 'acteur d’amorçage encore privilégié après échec').toBe(false);
    expect(actors[0].hash, 'acteur d’amorçage authentifiable par mot de passe').toBeNull();
    expect(actors[0].identitySubjectId, 'acteur d’amorçage rattaché au magasin').toBeNull();
    expect(actors[0].status).toBe('DISABLED');
    expect(actors[0].deleted, 'acteur d’amorçage encore visible').toBe(true);
    expect(actors[0].sessions, 'l’acteur technique a ouvert une session').toBe(0);

    // Aucun compte humain de l'organisation n'a été élevé au passage.
    expect(afterFailure.superAdmins).toEqual([]);

    // Le tenant du scénario précédent, déjà établi, est RESTÉ INTACT : le
    // scénario d'échec n'a pas d'emprise sur un autre organisation.
    const untouched = snapshotScenario(SCENARIO_OK);
    const stillDedicated = untouched.users.find((user) => user.identitySource === 'dev-local');
    expect(stillDedicated, 'le compte dédié de l’autre tenant a disparu').toBeDefined();
    expect(stillDedicated!.isSuperAdmin).toBe(true);
    expect(stillDedicated!.sessions, 'les sessions de l’autre tenant ont été purgées').toBe(1);
    expect(untouched.superAdmins).toEqual([SCENARIO_OK.login]);

    // Reprise : la même commande, avec la bonne organisation, termine le travail
    // en RÉUTILISANT l'acteur — sans en créer un second.
    const recovered = bootstrapScenario(scenario);
    expect(recovered.status, `reprise après échec : ${recovered.stderr}`).toBe(0);

    const afterRecovery = snapshotScenario(scenario);
    expect(afterRecovery.users.filter((user) => user.identitySource === 'dev-local')).toHaveLength(1);
    const actorsAfter = afterRecovery.users.filter((user) => user.identitySource === 'bootstrap-actor');
    expect(actorsAfter.length, 'la relance a multiplié les acteurs techniques').toBe(1);
    expect(actorsAfter[0].id, 'la relance a recréé un acteur au lieu de le réutiliser').toBe(actors[0].id);
    expect(actorsAfter[0].isSuperAdmin).toBe(false);
    expect(afterRecovery.superAdmins).toEqual([scenario.login]);
  }, 600_000);

  // Deuxième opt-in : ce parcours démarre l'application et le proxy, puis lance
  // le Chrome de l'hôte. Il reste dans ce describe pour partager la fixture
  // PostgreSQL déjà migrée — un describe séparé s'exécuterait APRÈS l'afterAll
  // qui détruit le namespace.
  it.skipIf(!BROWSER_ENABLED)('se connecte en HTTPS au compte DEV dédié à travers le proxy épinglé', async () => {
    // ── 1. Scénario propre, puis changement volontaire du mot de passe ───────
    const scenario = SCENARIO_BROWSER;
    const first = bootstrapScenario(scenario);
    expect(first.status, `amorçage du scénario navigateur : ${first.stderr}`).toBe(0);

    browserPassword = randomToken(16);
    const changed = runInApp('probe-dev-admin.ts', ['--mode', 'change-password'], {
      ...scenarioEnv(scenario),
      TEMPO_PROBE_CURRENT_PASSWORD: devAdminSecret,
      TEMPO_PROBE_NEW_PASSWORD: browserPassword,
    });
    expect(changed.status, `changement de mot de passe : ${changed.stderr}`).toBe(0);
    // Le secret d'installation ne rouvre plus rien : on ne le réutilise pas.
    expect(browserPassword !== devAdminSecret).toBe(true);

    // ── 2. Environnement du SERVEUR aligné sur le scénario, puis démarrage ───
    // Sans cette étape, le processus applicatif tournerait avec le login et
    // l'organisation d'un autre scénario (env.dev.test écrit pour SCENARIO_OK)
    // et la connexion n'éprouverait pas le compte réellement configuré.
    alignDevServerEnv(scenario);
    const devEnv = readFileSync(path.join(secretsDir, 'env.dev.test'), 'utf8');
    expect(devEnv).toContain(`TEMPO_DEV_ADMIN_LOGIN=${scenario.login}`);
    expect(devEnv).toContain(`TEMPO_DEV_ADMIN_ORG=${scenario.organization}`);
    // Le harnais exerce l'AUTORITÉ LOCALE : la connexion éprouve le chemin local
    // sur empreinte. Elle ne dit rien de l'exception du compte local en mode
    // partagé, qui reste à couvrir.
    expect(devEnv).toContain('TEMPO_IDENTITY_AUTHORITY=local');
    // Les secrets déjà en place ne sont pas écrasés.
    expect(devEnv).toContain(`TEMPO_DEV_ADMIN_PASSWORD=${devAdminSecret}`);

    // --force-recreate : un changement de contenu d'env_file ne recrée pas à
    // lui seul le conteneur, qui garderait l'environnement du démarrage précédent.
    composeOk(['up', '-d', '--force-recreate', 'tempo-dev-test', 'proxy-test']);
    expect(waitForHealthy('tempo-dev-test', 180), 'application jamais devenue saine').toBe('healthy');

    // L'image Caddy n'a pas de sonde de santé : c'est l'endpoint HTTPS réel qui
    // fait foi. L'IP privée est celle du conteneur postgres, dont l'espace
    // réseau est partagé par le proxy (network_mode: service:postgres).
    const containerIp = privateIp();
    // Le proxy doit être réellement prêt EN HTTPS : un conteneur Caddy démarré
    // sans certificat émis donne une connexion qui meurt au handshake. Attendre
    // la santé de l'application seule ne prouvait rien de ce côté.
    const ready = await waitForHttpsReady(containerIp, '/api/internal/ping', 120);
    expect(ready, `le proxy ne sert pas un HTTPS réel exploitable (dernier état : ${ready})`).toBe('HTTP 404');

    // ── 3. Navigateur de l'hôte, résolution limitée au processus du navigateur
    // Les matcheurs d'attente appartiennent à Playwright (expectBrowser) : ceux
    // de Vitest ne connaissent ni Page ni Locator.
    const { chromium, expect: expectBrowser } = await import('@playwright/test');
    const browser = await chromium.launch({
      executablePath: process.env.TEMPO_BROWSER_EXECUTABLE ?? '/usr/bin/google-chrome',
      // MAP ne vaut que pour ce processus Chrome : aucun DNS système, aucun
      // /etc/hosts, aucune écoute, aucune redirection sur l'hôte.
      args: [`--host-resolver-rules=MAP ${BROWSER_HOST} ${containerIp}`],
    });
    try {
      // ignoreHTTPSErrors : le certificat est émis par l'autorité interne de
      // Caddy (« tls internal » avec skip_install_trust). Ce test NE PRÉTEND PAS
      // valider la confiance OS dans cette autorité ; il valide le parcours
      // applicatif derrière un TLS réel.
      const context = await browser.newContext({ baseURL: BROWSER_ORIGIN, ignoreHTTPSErrors: true });
      const page = await context.newPage();

      // ── Routes internes fermées, même avant toute authentification ────────
      // Client Node à résolution forcée : context.request serait un client Node
      // sans les règles de résolution de Chrome et échouerait en ENOTFOUND.
      const internal = await fetchThroughPrivateIp(containerIp, '/api/internal/ping');
      expect(internal.status, 'une route interne est exposée').toBe(404);

      // ── STAGING reste protégé par Basic Auth ───────────────────────────────
      // Le cookie de routage est porté par la requête elle-même : rien n'est
      // injecté dans le navigateur pour une vérification qui n'est pas la sienne.
      // addCookies, lui, n'accepte PAS « url » ET « path » ensemble (refusé par
      // le Playwright installé) — « url » seul, qui vaut chemin « / ».
      const staging = await fetchThroughPrivateIp(containerIp, '/accueil', {
        cookie: 'tempo_runtime=staging',
      });
      expect(staging.status, 'STAGING servi sans authentification').toBe(401);
      expect(String(staging.headers['www-authenticate'] ?? '')).toMatch(/basic/i);

      // ── Routage DEV et connexion ───────────────────────────────────────────
      await context.addCookies([{ name: 'tempo_runtime', value: 'dev', url: BROWSER_ORIGIN }]);
      await page.goto('/login', { waitUntil: 'domcontentloaded' });
      await expectBrowser(page).toHaveURL(/\/login$/);

      // Identifiant correct, mot de passe faux : refus, aucune session créée,
      // aucune élévation accordée au passage.
      await page.getByLabel('Adresse email').fill(scenario.login);
      await page.getByLabel('Mot de passe').fill('mot-de-passe-volontairement-faux');
      await page.getByRole('button', { name: 'Se connecter' }).click();
      await expectBrowser(page.getByText(/Identifiants incorrects/i).first()).toBeVisible({ timeout: 30_000 });
      expect(page.url()).toContain('/login');

      const afterBadLogin = snapshotScenario(scenario);
      const badLoginAccount = afterBadLogin.users.find((user) => user.identitySource === 'dev-local');
      expect(badLoginAccount!.sessions, 'un échec de connexion a créé une session').toBe(0);
      expect(badLoginAccount!.isSuperAdmin).toBe(true);
      expect(afterBadLogin.superAdmins).toEqual([scenario.login]);

      // Connexion réelle avec le mot de passe changé, conservé en mémoire.
      await page.getByLabel('Adresse email').fill(scenario.login);
      await page.getByLabel('Mot de passe').fill(browserPassword ?? '');
      await page.getByRole('button', { name: 'Se connecter' }).click();
      await page.waitForURL('**/accueil', { timeout: 60_000 });
      await expectBrowser(page.getByRole('main')).toBeVisible();

      // Le cookie de session est bien celui de ce processus, Secure et HttpOnly :
      // rien n'a été affaibli pour rendre le test possible.
      const sessionCookie = (await context.cookies(BROWSER_ORIGIN))
        .find((cookie) => cookie.name === 'tempo_3011_session');
      expect(sessionCookie, 'aucun cookie de session émis').toBeDefined();
      expect(sessionCookie!.secure, 'cookie de session non Secure').toBe(true);
      expect(sessionCookie!.httpOnly, 'cookie de session lisible par le script').toBe(true);

      // Preuve côté base : la session existe, et une seule.
      const afterLogin = snapshotScenario(scenario);
      const account = afterLogin.users.find((user) => user.identitySource === 'dev-local');
      expect(account!.sessions, 'aucune session en base après la connexion').toBe(1);
      // Pas d'héritage de privilège : seul le compte dédié est élevé, et
      // l'administrateur humain de ce tenant ne l'est pas.
      expect(afterLogin.superAdmins).toEqual([scenario.login]);
      expect(afterLogin.users.find((user) => user.email === `dev-admin@${scenario.organization}.lan`)?.isSuperAdmin)
        .toBe(false);

      // Aucune fuite du secret dans la page rendue, et les routes internes
      // restent fermées une fois connecté.
      const html = await page.content();
      expect(browserPassword ? html.includes(browserPassword) : false,
        'le mot de passe apparaît dans la page rendue').toBe(false);
      // Route interne toujours fermée UNE FOIS CONNECTÉ, éprouvée depuis le
      // navigateur lui-même : la requête part de Chrome (donc de ses règles de
      // résolution) et transporte le vrai cookie de session, sans qu'on le
      // recopie à la main dans un client Node.
      const internalWhileAuthenticated = await page.evaluate(async () => {
        const response = await fetch('/api/internal/ping', { credentials: 'include' });
        return response.status;
      });
      expect(internalWhileAuthenticated, 'route interne exposée à un utilisateur connecté').toBe(404);

      await context.close();
    } finally {
      // Aucune capture d'écran n'est produite : elle pourrait fixer le secret
      // dans un fichier. Le mot de passe reste en mémoire jusqu'ici seulement.
      await browser.close();
    }
  }, 900_000);

  /**
   * Identité PARTAGÉE — fixture, PostgreSQL et routes internes.
   *
   * Deux processus RÉELS du même namespace : `tempo-authority-test` déclaré hôte
   * du magasin, `tempo-dev-test` simple client. Le magasin de l'hôte est peuplé
   * par les SEULS outils du produit — `bootstrap-tenant.ts` (organisation +
   * humain local) puis `scripts/migrate-identity-host.ts` (rattachement) — et
   * vérifié par `probe-shared-store.ts`. Aucune fixture artificielle.
   *
   * Les étapes Chrome appartiennent au test suivant, qui a son propre opt-in :
   * les contrôles PostgreSQL/HTTP ne sont pas masqués derrière lui.
   */
  it('partage l’identité entre le processus hôte et le client DEV', async () => {
    const scenario = SCENARIO_SHARED;

    // 1. Les SERVEURS long-vivants portent le scénario — `compose run -e` ne
    //    change pas leur configuration. Même slug des deux côtés : c'est une
    //    exigence du produit pour le rattachement d'origine.
    alignDevServerEnv(scenario);
    alignDevServerToSharedAuthority();
    alignAuthorityServerEnv(scenario);

    // Assertions en booléens : rendre le contenu d'un fichier d'environnement
    // dans un message d'échec exposerait les secrets qu'il contient.
    const devEnv = readFileSync(path.join(secretsDir, 'env.dev.test'), 'utf8');
    const authorityEnv = readFileSync(path.join(secretsDir, 'env.authority.test'), 'utf8');
    expect(devEnv.includes('TEMPO_IDENTITY_AUTHORITY=shared'), 'client non basculé en mode partagé').toBe(true);
    expect(devEnv.includes('TEMPO_IDENTITY_AUTHORITY_HOST=0'), 'client déclaré hôte').toBe(true);
    expect(devEnv.includes(`TEMPO_IDENTITY_AUTHORITY_TOKEN=${identityReadToken}`), 'client sans jeton de lecture').toBe(true);
    expect(devEnv.includes(identityWriteToken), 'jeton d’écriture présent côté client').toBe(false);
    expect(/(^|\n)TEMPO_IDENTITY_HOST_TOKEN=/.test(devEnv), 'clé d’écriture présente côté client').toBe(false);
    expect(devEnv.includes(`TEMPO_DEV_SELF_PROVISION_ORG=${scenario.organization}`), 'organisation d’ouverture non alignée').toBe(true);
    expect(devEnv.includes('APP_BASE_URL=https://tempo.test'), 'origine publique du client non HTTPS').toBe(true);
    expect(devEnv.includes('SESSION_COOKIE_NAME=tempo_3011_session'), 'cookie du client non distinct').toBe(true);
    expect(authorityEnv.includes('TEMPO_IDENTITY_AUTHORITY_HOST=1'), 'hôte non déclaré comme tel').toBe(true);
    expect(authorityEnv.includes(`TEMPO_IDENTITY_HOST_TOKEN=${identityWriteToken}`), 'hôte sans jeton d’écriture').toBe(true);
    expect(authorityEnv.includes('APP_BASE_URL=https://tempo.test'), 'origine publique de l’hôte non HTTPS').toBe(true);
    expect(authorityEnv.includes('SESSION_COOKIE_NAME=tempo_3010_session'), 'cookie de l’hôte non distinct').toBe(true);
    expect(authorityEnv.includes(identityReadToken), 'hôte sans jeton de lecture').toBe(true);

    // 2. Démarrage des deux processus, sans aucun port publié.
    composeOk(['up', '-d', '--force-recreate', 'tempo-authority-test', 'tempo-dev-test']);
    expect(waitForHealthy('tempo-authority-test', 180), 'autorité jamais devenue saine').toBe('healthy');
    expect(waitForHealthy('tempo-dev-test', 180), 'client jamais devenu sain').toBe('healthy');

    // 3. Le magasin de l'hôte est peuplé par le VRAI bootstrap : organisation +
    //    humain local, et PAS le compte DEV dédié (le bootstrap sait l'éviter
    //    quand isIdentityHost() est vrai).
    const otherBefore = snapshotScenario(SCENARIO_FAIL);
    const hostSeed = bootstrapHostTenant(scenario, sharedHumanPassword);
    expect(hostSeed.status, `amorçage du tenant hôte : ${sanitized(hostSeed.stderr)}`).toBe(0);

    // 4. Le script versionné du produit rattache cet humain au magasin.
    const migrated = runProductScript('migrate-identity-host.ts', [], 'tempo-authority-test');
    expect(migrated.status, `préparation du magasin : ${sanitized(migrated.stderr)}`).toBe(0);
    expect(migrated.stdout).toContain('magasin d’identités');
    // Au moins un humain réellement examiné et préparé : « exit 0 » sur un
    // magasin vide ne prouverait rien.
    const report = /(\d+) compte\(s\) examiné\(s\), (\d+) préparé\(s\)/.exec(migrated.stdout);
    expect(report, `compte rendu de préparation illisible : ${sanitized(migrated.stdout)}`).not.toBeNull();
    expect(Number(report![1]), 'aucun humain examiné par le script de préparation').toBeGreaterThanOrEqual(1);
    expect(Number(report![2]), 'aucun humain rattaché au magasin').toBeGreaterThanOrEqual(1);

    // 5. L'état attendu côté hôte : un compte humain ACTIF porte le sujet.
    const store = hostStoreSnapshot(scenario);
    expect(store).toMatchObject({
      humanExists: true,
      humanActive: true,
      linkedToSubject: true,
      sourceIsShared: true,
      subjectActive: true,
      subjectEmailMatches: true,
      originSlugMatches: true,
      humanNotSuperAdmin: true,
      noPrivilegedHumans: true,
      noPrivilegedActors: true,
      hashesAligned: true,
    });
    expect(store.subjectVersion, 'le sujet n’a pas de version').toBeGreaterThan(0);
    sharedStoreBaseline = store;

    // 6. Relance : bootstrap puis préparation une seconde fois. L'identité,
    //    l'empreinte et les sessions de l'humain sont CONSERVÉES.
    const reseedHost = bootstrapHostTenant(scenario, sharedHumanPassword);
    expect(reseedHost.status, `relance de l’amorçage hôte : ${sanitized(reseedHost.stderr)}`).toBe(0);
    const remigrated = runProductScript('migrate-identity-host.ts', [], 'tempo-authority-test');
    expect(remigrated.status, `relance de la préparation : ${sanitized(remigrated.stderr)}`).toBe(0);
    expect(hostStoreSnapshot(scenario)).toEqual(store);

    // 7. Un CLIENT ne peut pas exécuter la préparation du magasin.
    const migrateOnClient = runProductScript('migrate-identity-host.ts', [], 'tempo-dev-test');
    expect(migrateOnClient.status, 'un client a pu préparer le magasin de l’hôte').not.toBe(0);

    // 8. Séparation des jetons, sur les VRAIES routes internes de l'hôte.
    const hostProbe = runInApp('probe-shared-host.ts', [], {}, 'tempo-authority-test');
    expect(hostProbe.status, `sonde hôte : ${sanitized(hostProbe.stderr)}`).toBe(0);
    expect(lastJsonLine(hostProbe.stdout)).toMatchObject({
      writeReachesAuthority: true,
      readBlockedOnHostOp: true,
      anonymousBlockedOnHostOp: true,
      writeAcceptedOnReadOp: true,
      readAcceptedOnReadOp: true,
      // Un 404 de route absente ne doit jamais être lu comme une autorisation.
      unknownRouteIsNotAuthorization: true,
    });

    // 9. Le compte admin DEV dédié est établi EN mode partagé, puis son mot de
    //    passe est changé VOLONTAIREMENT par le service du produit. La connexion
    //    de ce compte est exercée dans le test navigateur suivant.
    const devSeed = bootstrapScenario(scenario);
    expect(devSeed.status, `amorçage du tenant client : ${sanitized(devSeed.stderr)}`).toBe(0);
    const changed = runInApp('probe-dev-admin.ts', ['--mode', 'change-password'], {
      ...scenarioEnv(scenario),
      TEMPO_PROBE_CURRENT_PASSWORD: devAdminSecret,
      TEMPO_PROBE_NEW_PASSWORD: sharedDevAdminPassword,
    });
    expect(changed.status, `changement volontaire du compte dédié : ${sanitized(changed.stderr)}`).toBe(0);
    expect(sharedDevAdminPassword !== devAdminSecret).toBe(true);

    // 10. Côté client : authentification RÉELLE via l'autorité, aucune voie
    //     d'écriture, et aucune route interne servie.
    const clientProbe = runInApp('probe-shared-client.ts', [], {
      TEMPO_PROBE_SHARED_EMAIL: sharedHumanEmail,
      TEMPO_PROBE_SHARED_PASSWORD: sharedHumanPassword,
    });
    expect(clientProbe.status, `sonde client : ${sanitized(clientProbe.stderr)}`).toBe(0);
    expect(lastJsonLine(clientProbe.stdout)).toMatchObject({
      authenticated: true,
      // Sans origine déclarée par l'hôte, aucune ouverture DEV contrôlée n'est
      // possible : ce booléen est ce qui distingue le vrai parcours de la
      // fixture orpheline.
      originReportedByHost: true,
      wrongPasswordRejected: true,
      writeRefusedByReadToken: true,
      clientWriteRefusedByTypedError: true,
      clientDoesNotServeInternal: true,
    });

    // 11. Le proxy n'expose aucune route interne, et STAGING reste protégé.
    composeOk(['up', '-d', '--force-recreate', 'proxy-test']);
    const proxyIp = privateIp();
    expect(await waitForHttpsReady(proxyIp, '/api/internal/ping', 120),
      'proxy indisponible en HTTPS après la bascule partagée').toBe('HTTP 404');
    const viaProxy = await fetchThroughPrivateIp(
      proxyIp, '/api/internal/identity/identities', { 'content-type': 'application/json' }, 443, 'POST',
    );
    expect(viaProxy.status, 'route d’écriture de l’autorité exposée par le proxy').toBe(404);
    const staging = await fetchThroughPrivateIp(proxyIp, '/accueil', { cookie: 'tempo_runtime=staging' });
    expect(staging.status, 'STAGING servi sans authentification en mode partagé').toBe(401);

    // 12. Aucun acteur technique privilégié, et le tenant voisin est intact.
    const finalClient = snapshotScenario(scenario);
    expect(finalClient.users.filter((user) => user.identitySource === 'bootstrap-actor' && !user.deleted)).toEqual([]);
    expect(snapshotScenario(SCENARIO_FAIL).users).toEqual(otherBefore.users);
  }, 900_000);

  /**
   * VRAIES connexions navigateur du mode partagé, derrière le proxy épinglé et
   * par les routes/actions normales de l'application :
   *
   *   A. l'humain synthétique se connecte sur L'HÔTE et subit le changement de
   *      mot de passe obligatoire ;
   *   B. le même humain se connecte sur le CLIENT DEV partagé : une ligne
   *      VIERGE est ouverte dans l'organisation d'origine, sans aucun droit
   *      hérité (ni super-administration, ni rôle d'administrateur) ;
   *   C. le compte admin DEV dédié se connecte EN mode partagé : le secret
   *      d'installation ne rouvre plus rien après le changement volontaire, le
   *      nouveau mot de passe est accepté, et une relance du bootstrap ne
   *      réinitialise rien.
   *
   * Opt-in navigateur explicite (RUN_LINUX_BROWSER_TESTS=1), comme le parcours
   * local, qui reste exercé indépendamment par son propre test.
   */
  it.skipIf(!BROWSER_ENABLED)('se connecte en HTTPS au magasin partagé à travers le proxy épinglé', async () => {
    const scenario = SCENARIO_SHARED;
    composeOk(['up', '-d', 'tempo-authority-test', 'tempo-dev-test', 'proxy-test']);
    expect(waitForHealthy('tempo-authority-test', 180), 'autorité absente pour le parcours partagé').toBe('healthy');
    expect(waitForHealthy('tempo-dev-test', 180), 'client absent pour le parcours partagé').toBe('healthy');

    const ip = privateIp();
    expect(await waitForHttpsReady(ip, '/api/internal/ping', 120),
      'proxy indisponible en HTTPS pour le parcours partagé').toBe('HTTP 404');

    const { chromium, expect: expectBrowser } = await import('@playwright/test');
    const browser = await chromium.launch({
      executablePath: process.env.TEMPO_BROWSER_EXECUTABLE ?? '/usr/bin/google-chrome',
      // MAP ne vaut que pour ce processus Chrome : aucun DNS système, aucun
      // /etc/hosts, aucune écoute, aucune redirection sur l'hôte.
      args: [`--host-resolver-rules=MAP ${BROWSER_HOST} ${ip}`],
    });
    const newPage = async (runtime?: 'dev') => {
      const context = await browser.newContext({ baseURL: BROWSER_ORIGIN, ignoreHTTPSErrors: true });
      if (runtime) await context.addCookies([{ name: 'tempo_runtime', value: runtime, url: BROWSER_ORIGIN }]);
      return { context, page: await context.newPage() };
    };
    type BrowserPage = Awaited<ReturnType<typeof newPage>>['page'];
    const submitLogin = async (page: BrowserPage, login: string, password: string) => {
      await page.getByLabel('Adresse email').fill(login);
      await page.getByLabel('Mot de passe').fill(password);
      await Promise.all([
        page.waitForResponse((response) => response.request().method() === 'POST'
          && new URL(response.url()).pathname === '/login', { timeout: 30_000 }),
        page.getByRole('button', { name: 'Se connecter' }).click(),
      ]);
    };
    /**
     * Refus d'identifiants attendu — et refus seul.
     *
     * Une autorité injoignable (URL hors contrat, jeton absent, processus éteint)
     * rend « Service de connexion indisponible », pas « Identifiants incorrects ».
     * Laisser expirer l'attente sur ce texte aurait fait échouer le test sans
     * nommer la cause ; l'ambiguïté est donc levée explicitement. Aucun contenu
     * de page, aucun en-tête ni aucune valeur sensible n'est rendu : seulement
     * la nature de la panne.
     */
    const expectCredentialsRejected = async (page: BrowserPage, label: string) => {
      // Attendre la fin de l'action et ne lire que l'alerte du formulaire :
      // le texte d'aide statique ne constitue jamais une réponse serveur.
      await expectBrowser(page.getByRole('button', { name: 'Se connecter' })).toBeEnabled({ timeout: 30_000 });
      const alert = page.locator('form').filter({ has: page.getByLabel('Mot de passe', { exact: true }) }).getByRole('alert');
      await expectBrowser(alert).toBeVisible({ timeout: 30_000 });
      const message = await alert.innerText();
      if (/indisponible/i.test(message)) {
        throw new Error(`${label} : autorité indisponible ; ce n'est pas un refus d'identifiants.`);
      }
      if (/contactez votre administrateur/i.test(message)) {
        throw new Error(`${label} : compte non rattaché à l'organisation attendue.`);
      }
      await expectBrowser(alert).toContainText(/Identifiants incorrects/i);

    };

    try {
      // ── A. Connexion de l'humain sur L'HÔTE ────────────────────────────────
      // Aucun cookie de routage : le proxy retombe sur le processus 3010, qui
      // est le magasin. C'est le parcours normal, aucune route dédiée.
      const host = await newPage();
      await host.page.goto('/login', { waitUntil: 'domcontentloaded' });
      await expectBrowser(host.page).toHaveURL(/\/login$/);

      await submitLogin(host.page, sharedHumanEmail, 'mot-de-passe-volontairement-faux');
      await expectCredentialsRejected(host.page, 'hôte, mot de passe erroné');
      expect(host.page.url()).toContain('/login');

      await submitLogin(host.page, sharedHumanEmail, sharedHumanPassword);
      // Le compte initial porte mustChangePassword : la garde de l'application
      // bloque l'entrée et renvoie vers l'écran obligatoire. Rien n'est désarmé.
      await host.page.waitForURL('**/mot-de-passe-provisoire', { timeout: 60_000 });
      await host.page.getByLabel('Mot de passe actuel').fill(sharedHumanPassword);
      await host.page.getByLabel('Nouveau mot de passe').fill(sharedHumanChosenPassword);
      await host.page.getByLabel('Confirmer').fill(sharedHumanChosenPassword);
      await host.page.getByRole('button', { name: 'Choisir mon mot de passe' }).click();
      await host.page.waitForURL('**/accueil', { timeout: 60_000 });
      await expectBrowser(host.page.getByRole('main')).toBeVisible();

      const hostCookie = (await host.context.cookies(BROWSER_ORIGIN))
        .find((cookie) => cookie.name === 'tempo_3010_session');
      expect(hostCookie, 'aucune cookie de session sur l’hôte').toBeDefined();
      expect(hostCookie!.secure, 'cookie de session de l’hôte non Secure').toBe(true);
      expect(hostCookie!.httpOnly, 'cookie de session de l’hôte lisible par le script').toBe(true);

      const hostAfterLogin = hostStoreSnapshot(scenario);
      expect(hostAfterLogin.sessions, 'aucune session en base sur l’hôte après la connexion').toBe(1);
      // Le changement obligatoire a fait basculer l'empreinte du compte ET celle
      // du sujet ensemble : les deux empreintes restent alignées.
      expect(hostAfterLogin.hashesAligned, 'empreintes du compte et du sujet divergentes').toBe(true);
      expect(hostAfterLogin.mustChangePassword, 'le changement obligatoire n’a pas été levé').toBe(false);
      expect(sharedStoreBaseline, 'aucune référence d’état du magasin hôte').not.toBeNull();
      expect(hostAfterLogin.subjectVersion)
        .toBeGreaterThan(sharedStoreBaseline!.subjectVersion);

      // ── B. Le même humain sur le CLIENT DEV partagé ────────────────────────
      const dev = await newPage('dev');
      await dev.page.goto('/login', { waitUntil: 'domcontentloaded' });
      await expectBrowser(dev.page).toHaveURL(/\/login$/);

      await submitLogin(dev.page, sharedHumanEmail, 'mot-de-passe-volontairement-faux');
      await expectCredentialsRejected(dev.page, 'client DEV, mot de passe erroné');

      // Mot de passe choisi SUR L'HÔTE : seul le magasin commun le connaît.
      await submitLogin(dev.page, sharedHumanEmail, sharedHumanChosenPassword);
      await dev.page.waitForURL('**/accueil', { timeout: 60_000 });
      await expectBrowser(dev.page.getByRole('main')).toBeVisible();

      const devCookie = (await dev.context.cookies(BROWSER_ORIGIN))
        .find((cookie) => cookie.name === 'tempo_3011_session');
      expect(devCookie, 'aucune cookie de session sur le client').toBeDefined();
      expect(devCookie!.secure, 'cookie de session du client non Secure').toBe(true);
      expect(devCookie!.httpOnly, 'cookie de session du client lisible par le script').toBe(true);
      // Cookies distincts : les deux processus ne partagent pas leur session.
      expect(devCookie!.value !== hostCookie!.value).toBe(true);

      const afterHuman = snapshotScenario(scenario);
      const human = afterHuman.users.find((user) => user.email === sharedHumanEmail);
      expect(human, 'aucune ligne DEV ouverte pour la personne authentifiée').toBeDefined();
      // Aucune donnée héritée, aucune élévation : la ligne est VIERGE.
      expect(human!.identitySource, 'la ligne DEV n’est pas adossée au magasin').toBe('shared');
      expect(human!.isSuperAdmin, 'la super-administration a fuité de l’hôte vers DEV').toBe(false);
      expect(human!.role, 'la ligne ouverte n’est pas vierge de rôle').toBe('EMPLOYEE');
      expect(human!.hash, 'une empreinte locale a été posée sur la ligne partagée').toBeNull();
      // Seul le compte dédié reste privilégié dans cette organisation.
      expect(afterHuman.superAdmins).toEqual([scenario.login]);

      // ── C. Le compte admin DEV dédié, EN mode partagé ──────────────────────
      const admin = await newPage('dev');
      await admin.page.goto('/login', { waitUntil: 'domcontentloaded' });
      await expectBrowser(admin.page).toHaveURL(/\/login$/);

      // Le secret d'installation ne rouvre plus rien depuis le changement.
      await submitLogin(admin.page, scenario.login, devAdminSecret);
      await expectCredentialsRejected(admin.page, 'compte dédié, secret d’installation périmé');
      expect(admin.page.url()).toContain('/login');

      await submitLogin(admin.page, scenario.login, sharedDevAdminPassword);
      await admin.page.waitForURL('**/accueil', { timeout: 60_000 });
      await expectBrowser(admin.page.getByRole('main')).toBeVisible();

      const adminCookie = (await admin.context.cookies(BROWSER_ORIGIN))
        .find((cookie) => cookie.name === 'tempo_3011_session');
      expect(adminCookie, 'aucune session pour le compte dédié en mode partagé').toBeDefined();
      expect(adminCookie!.secure).toBe(true);
      expect(adminCookie!.httpOnly).toBe(true);

      // Relance du bootstrap : rien n'est réinitialisé, aucune session perdue.
      const beforeReseed = snapshotScenario(scenario);
      const reseed = bootstrapScenario(scenario);
      expect(reseed.status, `relance du bootstrap en mode partagé : ${sanitized(reseed.stderr)}`).toBe(0);
      const afterReseed = snapshotScenario(scenario);
      expect(afterReseed.users).toEqual(beforeReseed.users);
      expect(afterReseed.superAdmins).toEqual([scenario.login]);

      // La session OUVERTE AVANT la relance est toujours valide : c'est le contrat
      // de l'idempotence (provisionDevLocalAdmin, lui, supprimerait les sessions —
      // le bootstrap ne le rappelle que si le compte dédié manque).
      await admin.page.goto('/accueil', { waitUntil: 'domcontentloaded' });
      await expectBrowser(admin.page).toHaveURL(/\/accueil$/);
      await expectBrowser(admin.page.getByRole('main')).toBeVisible();
      const stillActive = (await admin.context.cookies(BROWSER_ORIGIN))
        .find((cookie) => cookie.name === 'tempo_3011_session');
      expect(stillActive, 'la relance a fait disparaître la cookie de session').toBeDefined();
      expect(stillActive!.value === adminCookie!.value, 'la relance a remplacé la session en cours').toBe(true);
      expect(snapshotScenario(scenario).users.find((user) => user.identitySource === 'dev-local')!.sessions)
        .toBe(beforeReseed.users.find((user) => user.identitySource === 'dev-local')!.sessions);

      // Routes internes fermées une fois connecté, depuis Chrome lui-même.
      const internal = await admin.page.evaluate(async () => {
        const response = await fetch('/api/internal/identity/identities', {
          method: 'POST', credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'x@y.lan', password: 'tentative-12345678' }),
        });
        return response.status;
      });
      expect(internal, 'route interne de l’autorité atteignable depuis le navigateur').toBe(404);

      // Le secret d'installation doit être refusé et le mot de passe changé
      // accepté APRÈS la relance — mais dans un contexte ANONYME. Dans le contexte
      // authentifié, src/app/(public)/login/page.tsx redirige toute session valide
      // vers /accueil : on n'y verrait jamais le formulaire, et une page d'accueil
      // qui persiste ne prouverait en rien que l'ancien mot de passe est refusé.
      const anonymous = await newPage('dev');
      await anonymous.page.goto('/login', { waitUntil: 'domcontentloaded' });
      await expectBrowser(anonymous.page).toHaveURL(/\/login$/);

      await submitLogin(anonymous.page, scenario.login, devAdminSecret);
      await expectCredentialsRejected(anonymous.page, 'contexte anonyme, secret d’installation périmé');
      expect(anonymous.page.url(), 'l’ancien secret a ouvert une session').toContain('/login');
      expect((await anonymous.context.cookies(BROWSER_ORIGIN))
        .some((cookie) => cookie.name === 'tempo_3011_session'),
      'l’échec de connexion a tout de même déposé une session').toBe(false);

      await submitLogin(anonymous.page, scenario.login, sharedDevAdminPassword);
      await anonymous.page.waitForURL('**/accueil', { timeout: 60_000 });
      await expectBrowser(anonymous.page.getByRole('main')).toBeVisible();
      const freshCookie = (await anonymous.context.cookies(BROWSER_ORIGIN))
        .find((cookie) => cookie.name === 'tempo_3011_session');
      expect(freshCookie, 'le mot de passe changé n’a pas ouvert de session').toBeDefined();
      expect(freshCookie!.secure).toBe(true);
      expect(freshCookie!.httpOnly).toBe(true);
      // Session distincte de celle du contexte resté connecté : deux sessions
      // coexistent, ce qui confirme que la première n'a pas été balayée.
      expect(freshCookie!.value !== adminCookie!.value).toBe(true);

      await host.context.close();
      await dev.context.close();
      await admin.context.close();
      await anonymous.context.close();
    } finally {
      // Aucune capture d'écran : elle fixerait les secrets dans un fichier.
      await browser.close();
    }
  }, 900_000);
});

describe('pack Linux — harnais d’intégration désactivé par défaut', () => {
  it('ne s’exécute jamais sans demande explicite', () => {
    expect(ENABLED || process.env.RUN_LINUX_DOCKER_TESTS !== '1').toBe(true);
  });

  it('ne crée aucune ressource à l’importation', () => {
    const harness = readFileSync(path.join(ROOT, 'tests', 'integration', 'linux-deployment-package.test.ts'), 'utf8');
    // Tout ce qui précède le premier describe est du code d'importation : il ne
    // doit ni créer de répertoire, ni lancer de processus.
    const preamble = harness.slice(0, harness.indexOf('describe.skipIf'));
    // Les déclarations de fonctions sont admises ; pas les APPELS de premier
    // niveau, qui seuls s'exécuteraient à l'importation.
    expect(preamble).not.toMatch(/^mkdirSync\(/m);
    expect(preamble).not.toMatch(/^writeFileSync\(/m);
    expect(preamble).not.toMatch(/^spawnSync\(/m);
    expect(preamble).not.toMatch(/^rmSync\(/m);
    expect(preamble).not.toMatch(/=\s*mkdtemp/);
    expect(preamble).not.toMatch(/^const \w+ = (workspace|stateDir|secretsDir|project)\b/m);
    // Les chemins de travail sont des « let », assignés dans beforeAll.
    expect(preamble).toMatch(/^let workspace = '';/m);
    expect(preamble).toMatch(/^let project = '';/m);
  });

  it('ne génère aucun secret à l’importation du module', () => {
    // CONTRÔLE DE COMPORTEMENT, pas une recherche de chaîne : une recherche
    // raterait un appel indirect (const, fonction utilitaire, initialiseur).
    // Chaque appel à la source de secrets enregistre l'état de la porte
    // d'opt-in AU MOMENT où il a lieu. Sans RUN_LINUX_DOCKER_TESTS, cette porte
    // ne s'ouvre jamais : la moindre génération au niveau import — directe ou
    // par appel intermédiaire — laisse ici une entrée « afterGate: false ».
    const tooEarly = secretCalls.filter((call) => !call.afterGate);
    expect(tooEarly, `${tooEarly.length} secret(s) générés avant l’ouverture de la porte d’opt-in`).toEqual([]);
    // Le compteur est bien alimenté : s'il ne l'était jamais, le test ci-dessus
    // serait vrai par inattention. Il ne peut pas être vide quand l'opt-in est
    // actif, car beforeAll génère alors projet, clés et jetons.
    if (ENABLED) expect(secretCalls.length).toBeGreaterThan(0);
  });

  it('n’utilise aucune image flottante et ne publie aucun port', () => {
    const composeText = readFileSync(COMPOSE_FILE, 'utf8');
    expect(composeText).not.toMatch(/^\s*ports:/m);
    expect(composeText).toMatch(/image: \$\{TEMPO_PG_IMAGE\}/);
    expect(composeText).toMatch(/image: \$\{TEMPO_CADDY_IMAGE\}/);
    for (const section of ['node', 'postgres', 'caddy']) {
      expect(lockedRef(section), section).toMatch(/@sha256:[0-9a-f]{64}$/);
    }
  });

  it('ne transmet aucun secret par la ligne de commande', () => {
    const harness = readFileSync(path.join(ROOT, 'tests', 'integration', 'linux-deployment-package.test.ts'), 'utf8');
    expect(harness).not.toMatch(/-c\s*[\n ]*`DATABASE_URL=/);
    expect(harness).not.toMatch(/-e\s+DATABASE_URL=/);
    expect(harness).toMatch(/'-e', 'DATABASE_URL'/);
  });

  it('sonde la santé par docker inspect, jamais par recherche textuelle', () => {
    const harness = readFileSync(path.join(ROOT, 'tests', 'integration', 'linux-deployment-package.test.ts'), 'utf8');
    expect(harness).toContain('health_of');
    expect(harness).not.toMatch(/compose\(\['ps'\]\)\.includes\('healthy'\)/);
  });

  it('fait réellement traverser les variables d’amorçage jusqu’au conteneur', () => {
    // Défaut constaté en réel : `spawnSync(..., { env })` ne configure que le
    // processus docker compose de l'hôte. Sans `-e NOM`, le conteneur ne reçoit
    // rien et l'amorçage meurt avant toute création de compte. Ce test exerce la
    // transmission avec un client factice, sans Docker, et ne divulgue aucun
    // secret : la valeur n'est écrite que dans un fichier de relevé 0700.
    const dir = path.join(tmpdir(), `tempo-env-${randomToken(6)}`);
    mkdirSync(dir, { recursive: true });
    const argvFile = path.join(dir, 'argv');
    const envFile = path.join(dir, 'env');
    const client = path.join(dir, 'docker');
    const secret = `secret-${randomToken(16)}`;
    writeFileSync(client, [
      '#!/bin/sh',
      'printf \'%s\\n\' "$@" > "$RECORD_ARGV"',
      'printf \'%s\' "${TEMPO_BOOTSTRAP_ADMIN_PASSWORD-}" > "$RECORD_ENV"',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o700 });

    const previousBin = dockerBin;
    const previousArgv = process.env.RECORD_ARGV;
    const previousEnv = process.env.RECORD_ENV;
    try {
      process.env.RECORD_ARGV = argvFile;
      process.env.RECORD_ENV = envFile;
      dockerBin = client;

      const built = appRunArgs('bootstrap-tenant.ts', ['--environment', 'dev'], {
        TEMPO_BOOTSTRAP_ADMIN_PASSWORD: secret,
        TEMPO_NOT_FORWARDED: 'témoin-hors-liste',
      });
      expect(compose(built.args, { env: built.env }).status).toBe(0);

      const argv = readFileSync(argvFile, 'utf8');
      const tokens = argv.split('\n');
      const received = readFileSync(envFile, 'utf8');

      // 1. La variable est demandée au conteneur, par NOM, sans valeur collée.
      const index = tokens.indexOf('TEMPO_BOOTSTRAP_ADMIN_PASSWORD');
      expect(index, 'le nom n’atteint pas docker compose : la variable reste côté hôte').toBeGreaterThan(0);
      expect(tokens[index - 1]).toBe('-e');
      expect(tokens).not.toContain(`TEMPO_BOOTSTRAP_ADMIN_PASSWORD=${secret}`);

      // 2. La valeur voyage par l'environnement, jamais par la ligne de commande.
      expect(received).toBe(secret);
      expect(argv).not.toContain(secret);

      // 3. Contrôle de divergence : une variable hors liste n'est pas relayée.
      expect(argv).not.toContain('TEMPO_NOT_FORWARDED');
      expect(built.env.TEMPO_NOT_FORWARDED).toBeUndefined();
    } finally {
      dockerBin = previousBin;
      if (previousArgv === undefined) delete process.env.RECORD_ARGV;
      else process.env.RECORD_ARGV = previousArgv;
      if (previousEnv === undefined) delete process.env.RECORD_ENV;
      else process.env.RECORD_ENV = previousEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isole réellement les scénarios d’amorçage', () => {
    // Le huitième run a échoué pour une raison simple : les deux scénarios
    // partageaient organisation ET identifiant, donc le second trouvait le
    // compte créé par le premier et ne provoquait plus aucune erreur. Ce
    // contrôle porte sur les VALEURS réellement transmises, pas sur un
    // commentaire du test.
    const scenarios = [SCENARIO_OK, SCENARIO_FAIL, SCENARIO_BROWSER];
    const organizations = scenarios.map((scenario) => scenarioEnv(scenario).TEMPO_DEV_ADMIN_ORG);
    const logins = scenarios.map((scenario) => scenarioEnv(scenario).TEMPO_DEV_ADMIN_LOGIN);
    expect(new Set(organizations).size, 'deux scénarios partagent une organisation').toBe(scenarios.length);
    expect(new Set(logins).size, 'deux scénarios partagent un identifiant de compte local').toBe(scenarios.length);

    // L'identifiant du compte local est globalement unique : deux scénarios qui
    // l'échangeraient se marcheraient dessus même avec des organisations
    // distinctes.
    for (const scenario of scenarios) {
      const env = scenarioEnv(scenario);
      expect(env.TEMPO_PROBE_ORGANIZATION, 'la sonde observerait un autre tenant').toBe(env.TEMPO_DEV_ADMIN_ORG);
      const args = bootstrapArgsFor(scenario);
      expect(args).toContain(scenario.organization);
      expect(args[args.indexOf('--admin-email') + 1]).toBe(`dev-admin@${scenario.organization}.lan`);
    }

    // Les identifiants doivent être des handles valides : un identifiant refusé
    // par le produit ferait échouer provisionDevLocalAdmin pour la mauvaise
    // raison.
    for (const login of logins) {
      expect(login).toMatch(/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/);
    }

    // Aucun identifiant de scénario n'est relayé par valeur dans argv : seuls les
    // noms traversent, la valeur reste dans l'environnement du processus.
    const built = appRunArgs('bootstrap-tenant.ts', bootstrapArgsFor(SCENARIO_FAIL), {
      ...scenarioEnv(SCENARIO_FAIL),
      TEMPO_BOOTSTRAP_ADMIN_PASSWORD: 'secret-a-ne-jamais-rendu-public',
    });
    expect(built.args).not.toContain(SCENARIO_FAIL.organization);
    expect(built.args.join(' ')).not.toContain('TEMPO_DEV_ADMIN_ORG=');
    expect(built.env.TEMPO_DEV_ADMIN_ORG).toBe(SCENARIO_FAIL.organization);
  });

  it('résout le nom de service vers l’IP privée sans rien ajouter à l’hôte', async () => {
    // Défaut constaté à l'exécution : `context.request` de Playwright est un
    // client Node qui ignore --host-resolver-rules (propre à Chrome) et tombait
    // en getaddrinfo ENOTFOUND. Ce test exerce le mécanisme de remplacement,
    // sans Docker et sans réseau : BROWSER_HOST n'existe nulle part, seule la
    // résolution forcée peut faire aboutir la requête.
    const dir = path.join(tmpdir(), `tempo-tls-${randomToken(6)}`);
    mkdirSync(dir, { recursive: true });
    const keyFile = path.join(dir, 'key.pem');
    const certFile = path.join(dir, 'cert.pem');
    const generated = spawnSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile,
      '-days', '1', '-subj', '/CN=tempo.test', '-addext', 'subjectAltName=DNS:tempo.test',
    ], { encoding: 'utf8' });
    expect(generated.status, `certificat de test : ${generated.stderr}`).toBe(0);

    const seen: { host?: string; sni?: string } = {};
    const server = https.createServer(
      { key: readFileSync(keyFile), cert: readFileSync(certFile) },
      (request, response) => {
        seen.host = request.headers.host;
        const sni = (request.socket as tls.TLSSocket).servername;
        seen.sni = typeof sni === 'string' ? sni : undefined;
        response.writeHead(request.url === '/api/internal/ping' ? 404 : 200);
        response.end();
      },
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const closed = await fetchThroughPrivateIp('127.0.0.1', '/api/internal/ping', {}, port);
      expect(closed.status, 'la route interne devrait être refusée par le proxy simulé').toBe(404);

      // Host et SNI sont bien ceux du nom de service, pas de l'IP : le proxy
      // réel choisirait son site et son certificat sur ces valeurs.
      expect(seen.host, 'le nom d’hôte a été remplacé par l’IP').toBe(BROWSER_HOST);
      expect(seen.sni, 'le SNI n’est pas transmis : le TLS réel ne serait pas servi').toBe(BROWSER_HOST);

      // Contrôle de divergence : le client dial L'IP qu'on lui donne. Ici une
      // IP loopback sur un port fermé doit échouer immédiatement — si le client
      // ignorait la résolution forcée, il joindrait le serveur réel et cette
      // attestation ne tiendrait plus.
      await expect(fetchThroughPrivateIp('127.0.0.1', '/', {}, 1)).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

// ── Câblage de l'assistant d'installation ─────────────────────────────────────
// Vérification d'intégration sur les VRAIS fichiers du dépôt : point d'entrée,
// délégation, CLI conservée et permissions du pack. Aucun Docker, aucune
// installation, aucune écriture système : l'installateur n'est jamais lancé.
// Les parcours interactifs (questions, corrections, annulation, Ctrl-C,
// arguments réellement transmis) sont exercés dans
// tests/unit/linux-install-wizard.test.ts avec un installateur FACTICE ; le
// présent lot ne fait que garantir que l'assistant est bien branché sur le vrai.
describe('assistant d’installation : câblage sur le véritable installateur', () => {
  const PACK_ENTRY = path.join(ROOT, 'install-tempo.sh');
  const WIZARD_ENTRY = path.join(PACK, 'bin', 'tempo-install-wizard.sh');
  const INSTALLER = path.join(PACK, 'bin', 'install-tempo.sh');
  const WIZARD_LIB = path.join(PACK, 'lib', 'install-wizard.sh');

  it('ouvre l’assistant depuis la racine du pack et le délègue sans le réécrire', () => {
    const entry = readFileSync(PACK_ENTRY, 'utf8');
    expect(entry).toContain('tempo-install-wizard.sh');
    // La CLI historique reste le chemin par défaut : la délégation est un ajout,
    // pas un remplacement du véritable installateur.
    expect(entry).toContain('--pack-root "$ROOT" "$@"');
    expect(entry).toContain('install-tempo.sh');
  });

  it('refuse de lire sans terminal plutôt que d’attendre sur un pipe', () => {
    const result = spawnSync('bash', [PACK_ENTRY], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('--non-interactive');
  });

  it('garde la CLI de l’installateur et accepte chaque option que l’assistant émet', () => {
    const help = spawnSync('bash', [INSTALLER, '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--non-interactive');
    expect(help.stdout).toContain('--assistant');

    // Chaque option produite par l'assistant doit exister chez l'installateur :
    // une option inventée ici mourrait plus tard, en réel, dans un apt déjà lancé.
    const emitted = [...readFileSync(WIZARD_LIB, 'utf8').matchAll(/--([a-z][a-z-]+) "\$\{?WIZ_/g)]
      .map((match) => `--${match[1]}`);
    expect(emitted.length).toBeGreaterThanOrEqual(9);
    for (const option of new Set(emitted)) {
      expect(help.stdout, `l'installateur ne connaît pas ${option}`).toContain(option);
    }
  });

  it('ne connaît aucune option inconnue, ni à l’assistant ni à l’installateur', () => {
    const wizard = spawnSync('bash', [WIZARD_ENTRY, '--option-inexistante'], { encoding: 'utf8' });
    expect(wizard.status).not.toBe(0);
    expect(wizard.stderr).toContain('Option inconnue');
    const installer = spawnSync('bash', [INSTALLER, '--option-inexistante'], { encoding: 'utf8' });
    expect(installer.status).not.toBe(0);
  });

  it('confie toute modification au véritable installateur du pack', () => {
    // Les commentaires mentionnent l'assistant et mettent en garde contre eval :
    // c'est le CODE qui doit rester propre, pas le texte du fichier.
    const code = readFileSync(WIZARD_LIB, 'utf8')
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
    // L'assistant ne s'appelle jamais lui-même et n'improvise aucun binaire
    // d'installation : il n'y a qu'un seul exécutant, celui du pack.
    expect(code).toContain('${TEMPO_PACK_DIR}/bin/install-tempo.sh');
    expect(code).not.toMatch(/tempo-install-wizard\.sh/);
    expect(code).not.toMatch(/^\s*(?:sudo\s+)?(?:docker|apt-get|apt|systemctl)\b/m);
    // Les arguments forment un tableau bash, jamais une chaîne réévaluée.
    expect(code).toContain('"${WIZ_INSTALLER_ARGS[@]}"');
    expect(code).not.toMatch(/\beval\b/);
  });

  it('ne transmet les options opérateur que sous opt-in explicite, garde backend incluse', () => {
    const code = readFileSync(WIZARD_LIB, 'utf8')
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
    // Le profil jetable n'est ajouté que si l'opt-in est posé ET si le chemin
    // porte le suffixe _test : la garde de l'installateur n'est pas contournée.
    expect(code).toContain('TEMPO_ALLOW_DISPOSABLE_TEST');
    expect(code).toContain('*_test');
    expect(code).toContain('--disposable-test');
    expect(code).toContain('TEMPO_WIZARD_SKIP_DOCKER_INSTALL');
    expect(code).toContain('--skip-docker-install');
    // Aucune de ces deux options n'est ajoutée sans condition : chacune est
    // portée par le drapeau que l'opt-in a seul le droit de poser.
    expect(code).toMatch(/if \[\[ "\$WIZ_DISPOSABLE_TEST" == "1" \]\]; then\s*\n\s*WIZ_INSTALLER_ARGS\+=\(--disposable-test\)/);
    expect(code).toMatch(/if \[\[ "\$WIZ_SKIP_DOCKER_INSTALL" == "1" \]\]; then\s*\n\s*WIZ_INSTALLER_ARGS\+=\(--skip-docker-install\)/);
  });

  it('ne fait jamais voyager l’environnement du cycle dans argv ni la spec PTY', () => {
    // Le pilote est le seul endroit du harnais où un environnement complet est
    // manipulé : il doit le transmettre par l'option env du processus, jamais
    // par la ligne de commande, où `ps` le rendrait lisible.
    const canary = `CANARY-${Date.now()}`;
    const invocation = wizardPtyInvocation(
      { cmd: ['bash', 'install-tempo.sh', '--assistant'], inputs: ['OUI'] },
      { ...process.env, TEMPO_CYCLE_CANARY: canary },
    );
    expect(invocation.args).toEqual(['-c', expect.any(String)]);
    expect(invocation.args.join(' ')).not.toContain(canary);
    expect(invocation.input).not.toContain(canary);
    expect(invocation.input).not.toContain('TEMPO_CYCLE_CANARY');
    expect(invocation.input).not.toContain('PATH=');
    expect(invocation.env?.TEMPO_CYCLE_CANARY).toBe(canary);
  });

  it('ne divulgue aucune sortie brute dans les erreurs techniques du pilote PTY', () => {
    const canary = randomBytes(24).toString('hex');
    const base = { status: 0, stdout: '', stderr: `password=${canary}` };
    const cases = [
      { ...base, error: new Error(canary) },
      { ...base, status: 3 },
      { ...base, stdout: `invalid-json-${canary}` },
      { ...base, stdout: JSON.stringify({ exit: canary }) },
      { ...base, stdout: JSON.stringify({ exit: -15, output: `password=${canary}`, timedOut: true, pending: 0, pgid: 123, groupClean: true }) },
    ];
    for (const result of cases) {
      let message = '';
      try { decodeWizardPtyResult(result); } catch (error) {
        message = error instanceof Error ? error.message : '';
      }
      expect(message, 'une erreur technique doit rester explicite').not.toBe('');
      expect(message.includes(canary), 'le diagnostic ne doit pas reprendre les données brutes').toBe(false);
    }
  });

  it('attend une nouvelle invite avant de transmettre la réponse suivante au terminal', () => {
    const run = runInPty(['python3', '-c', [
      'import select,sys',
      'print("FIRST-PROMPT",flush=True)',
      'assert input()=="go"',
      'assert not select.select([sys.stdin],[],[],1.2)[0], "premature input"',
      'print("SECOND-PROMPT",flush=True)',
      'assert input()=="done"',
      'print("ACCEPTED",flush=True)',
    ].join('\n')], { inputs: ['go', 'done'], waitFor: { 0: 'FIRST-PROMPT', 1: 'SECOND-PROMPT' }, timeout: 10 });
    expect(run.exit, run.output).toBe(0);
    expect(run.pending).toBe(0);
    expect(run.output).toContain('ACCEPTED');
  }, 20_000);

  it('expurge aussi le chemin réel de dépassement PTY avant tout diagnostic d’installation', () => {
    const canary = randomBytes(24).toString('hex');
    let message = '';
    try {
      runInPty(['python3', '-c', 'import os,time; print("password="+os.environ["TEMPO_PTY_CANARY"],flush=True); time.sleep(30)'], {
        inputs: [],
        env: { ...process.env, TEMPO_PTY_CANARY: canary },
        timeout: 0.5,
      });
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).toContain('délai PTY dépassé');
    expect(message).toContain('sortie -15');
    expect(message.includes(canary), 'la sortie brute ne doit jamais apparaître dans une exception').toBe(false);
  }, 45_000);

  it('livre l’assistant exécutable dans le pack', () => {
    // Le bit exécutable du fichier de travail est ce que l'archive embarque.
    expect(statSync(WIZARD_ENTRY).mode & 0o111).not.toBe(0);
    // Une distribution par clone exige aussi le mode du dépôt ; contrôlé seulement
    // si le fichier est déjà suivi, pour ne pas faire échouer un lot avant commit.
    const tracked = spawnSync('git', ['ls-files', '-s', '--', path.relative(ROOT, WIZARD_ENTRY)], {
      encoding: 'utf8',
      cwd: ROOT,
    });
    expect(tracked.status, tracked.stderr).toBe(0);
    if (tracked.stdout.trim() !== '') {
      expect(tracked.stdout.trim(), "l'assistant doit être versionné avec le mode exécutable").toMatch(/^100755 /);
    }
    // Le pack est copié en bloc par le script d'archive : le nouveau bin est
    // embarqué sans liste à maintenir.
    const builder = readFileSync(path.join(ROOT, 'scripts', 'build-linux-package.sh'), 'utf8');
    expect(builder).toMatch(/deploy\/linux/);
  });
});

// L'exploitant fournit une archive déjà extraite et vérifiée. Aucun port de
// l'hôte, DNS, hosts, socket externe ou service permanent n'est ajouté.
describe.skipIf(!INSTALL_ENABLED)('archive Linux : véritable installation et cycle de vie', () => {
  let ownedRoot = '';
  let instanceDir = '';
  let packageRoot = '';
  let launcherTemp = '';
  let instanceId = '';
  let instanceProject = '';
  let publicIp = '';
  let chosenPassword = '';
  let originalFingerprint = '';
  let originalFiles = '';
  const updateTestFile = UPDATE_TEST_FILE;
  const operatorEnv = () => ({ ...process.env, TEMPO_ALLOW_DISPOSABLE_TEST: '1' });

  let diagnosticSequence = 0;
  function diagnosticSecrets(): string[] {
    const values = [chosenPassword];
    const directory = path.join(instanceDir, 'secrets');
    if (!existsSync(directory)) return values;
    for (const name of readdirSync(directory)) {
      const file = path.join(directory, name);
      if (!lstatSync(file).isFile()) continue;
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line || line.startsWith('#')) continue;
        const separator = line.indexOf('=');
        if (separator >= 0) values.push(line.slice(separator + 1).trim());
      }
    }
    return values;
  }
  // Consigne le relevé redigé d'une opération d'installation, hors du répertoire
  // jetable. Partagée par la CLI et par le pilotage en assistant : une seule
  // politique de secrets et de garde d'emplacement pour les deux voies.
  function recordDiagnostic(operationName: string, raw: string, exitLabel: string | number | null): string {
    const diagnostic = publicInstallDiagnostic(raw, diagnosticSecrets());
    const destination = process.env.TEMPO_INSTALL_DIAGNOSTIC_DIR;
    if (!destination) return diagnostic;
    if (!path.isAbsolute(destination)) throw new Error('TEMPO_INSTALL_DIAGNOSTIC_DIR doit être absolu.');
    mkdirSync(destination, { recursive: true, mode: 0o700 });
    if (lstatSync(destination).isSymbolicLink()) throw new Error('Répertoire de diagnostic symbolique refusé.');
    const relative = path.relative(realpathSync(ownedRoot), realpathSync(destination));
    if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) throw new Error('Le diagnostic doit être conservé hors du répertoire jetable.');
    const file = path.join(destination, `${Date.now()}-${process.pid}-${++diagnosticSequence}-${operationName}.log`);
    // Un statut absent n'est pas un zéro : le rendre tel quel masquerait un
    // processus tué avant d'avoir pu rendre son code.
    const exitText = exitLabel === null ? 'non obtenu' : String(exitLabel);
    writeFileSync(file, `operation=${operationName}\nexit=${exitText}\n${diagnostic}\n`, { mode: 0o600, flag: 'wx' });
    return diagnostic;
  }
  function invoke(command: string, args: string[], input?: string, env: NodeJS.ProcessEnv = operatorEnv()) {
    const result = spawnSync(command, args, { encoding: 'utf8', input, env, maxBuffer: 128 * 1024 * 1024 });
    // Liste fermée : les commandes SQL/empreintes ne peuvent jamais activer
    // cette sortie, même si elles échouent. Ne pas consigner argv ni stdin.
    const updateChild = isUpdateChildInvocation(command, args);
    const operationName = updateChild ? 'linux-update-rollback.test.ts' : command === 'bash' ? path.basename(args[0] ?? '') : '';
    const diagnosable = updateChild || ['install-tempo.sh', 'tempo-health.sh', 'tempo-bootstrap.sh'].includes(operationName);
    let diagnostic = '';
    if (diagnosable) {
      diagnostic = recordDiagnostic(operationName, `${result.stdout ?? ''}\n${result.stderr ?? ''}`, result.status ?? 'signal');
    }
    if (result.status !== 0) throw new Error(`Cycle Linux : ${operationName || path.basename(command)} a échoué (${result.status ?? 'signal'}).${diagnostic ? `\n${diagnostic.slice(-4096)}` : ''}`);
    return result.stdout ?? '';
  }
  // Cycle conduit par l'ASSISTANT : le point d'entrée réel de l'archive
  // (install-tempo.sh --assistant) est piloté dans un vrai terminal, et c'est
  // toujours le VRAI installateur qui travaille. Aucun installateur n'est
  // remplacé, aucune source d'archive n'est modifiée après les empreintes.
  function interactiveInstallCommand() {
    const entry = INSTALL_VIA_MENU && INSTALL_SINGLE_FILE
      ? INSTALL_SINGLE_FILE
      : path.join(packageRoot, 'install-tempo.sh');
    if (!path.isAbsolute(entry) || !statSync(entry).isFile()) throw new Error('Point d’entrée interactif absolu requis.');
    return ['bash', entry, INSTALL_VIA_MENU ? '--menu' : '--assistant', '--state-dir', instanceDir];
  }
  function interactiveInstallEnvironment() {
    return {
      ...process.env,
      TEMPO_ALLOW_DISPOSABLE_TEST: '1',
      TEMPO_WIZARD_SKIP_DOCKER_INSTALL: '1',
      ...(launcherTemp ? { TMPDIR: launcherTemp } : {}),
    };
  }
  function assertLauncherClean() {
    if (launcherTemp) {
      expect(readdirSync(launcherTemp).filter((name) => name.startsWith('tempo-installer.')),
        'extraction privée du fichier autonome encore présente après sa sortie').toEqual([]);
    }
  }
  function installThroughAssistant() {
    const answers = [
      instanceDir,              // le --state-dir proposé est conservé tel quel
      'lifecycle-pack',         // organisation
      'admin@lifecycle.test',   // courriel de l'administrateur
      'Admin',
      'Validation',
      '',                       // menu du résumé : continuer
      'OUI',                    // confirmation explicite de la mutation système
    ];
    const run = runInPty(
      interactiveInstallCommand(),
      {
        // Éprouver aussi les vraies actions Santé / Accès / CA du menu après
        // l'installation, avant toute connexion et sauvegarde du cycle.
        inputs: INSTALL_VIA_MENU ? ['1', ...answers, '2', '', '3', '', '4', 'OUI', '', '0'] : answers,
        // Les réponses de gestion ne partent jamais pendant la construction
        // Docker : attendre l'invite suivante, exactement comme un humain.
        waitFor: INSTALL_VIA_MENU ? {
          0: 'Votre choix [0–7]', 8: 'Votre choix [0–7]', 9: 'Entrée pour revenir',
          10: 'Votre choix [0–7]', 11: 'Entrée pour revenir', 12: 'Votre choix [0–7]',
          13: 'Saisissez OUI', 14: 'Entrée pour revenir', 15: 'Votre choix [0–7]',
        } : undefined,
        env: interactiveInstallEnvironment(),
        timeout: 1_100,
      },
    );
    const diagnostic = recordDiagnostic('install-tempo.sh(assistant)', run.output, run.exit);
    if (run.exit !== 0) throw new Error(`Cycle Linux : l'assistant a échoué (${run.exit}).${diagnostic ? `\n${diagnostic.slice(-4096)}` : ''}`);
    assertLauncherClean();
    expect(run.pending, 'toutes les réponses publiques du scénario doivent avoir été transmises').toBe(0);
    if (INSTALL_VIA_MENU) {
      expect(run.output).toContain('T E M P O');
      expect(run.output).toContain('ACCÈS À TEMPO');
      expect(run.output).not.toContain('L’opération a échoué');
    }
    if (!run.output.includes('Tempo est installé')) throw new Error(`Cycle Linux : l'assistant n'a pas atteint son écran final.${diagnostic ? `\n${diagnostic.slice(-4096)}` : ''}`);
    // Les valeurs rendues à l'exploitant doivent être celles réellement écrites.
    const persisted = state();
    if (!run.output.includes(`https://${persisted.lanHost}`)) throw new Error("Cycle Linux : l'écran final de l'assistant ne rend pas l'adresse réellement persistée.");
  }
  // Relance conduite par l'ASSISTANT, sur l'état déjà persisté et après le
  // changement volontaire de mot de passe : c'est le même point d'entrée
  // (--assistant) dans un vrai terminal, pas une invocation CLI déguisée. Elle
  // doit se contenter de relancer, sans rien redemander et sans rotation.
  function relaunchThroughAssistant() {
    const persisted = state();
    const expectedUrl = `https://${persisted.lanHost}${persisted.httpsPort === 443 ? '' : `:${persisted.httpsPort}`}`;
    const run = runInPty(
      interactiveInstallCommand(),
      {
        // Entrée au menu (relancer) puis confirmation explicite : rien d'autre.
        inputs: INSTALL_VIA_MENU ? ['1', '', 'OUI', '0'] : ['', 'OUI'],
        waitFor: INSTALL_VIA_MENU ? { 0: 'Votre choix [0–7]', 3: 'Votre choix [0–7]' } : undefined,
        env: interactiveInstallEnvironment(),
        timeout: 1_100,
      },
    );
    const diagnostic = recordDiagnostic('install-tempo.sh(assistant relance)', run.output, run.exit);
    if (run.exit !== 0) throw new Error(`Cycle Linux : la relance par l'assistant a échoué (${run.exit}).${diagnostic ? `\n${diagnostic.slice(-4096)}` : ''}`);
    assertLauncherClean();
    expect(run.pending).toBe(0);
    if (!run.output.includes('Tempo est installé')) throw new Error("Cycle Linux : la relance par l'assistant n'a pas atteint son écran final.");
    if (!run.output.includes('Instance existante reconnue')) throw new Error("Cycle Linux : la relance n'a pas reconnu l'état persisté comme une relance.");
    if (!run.output.includes(expectedUrl)) throw new Error(`Cycle Linux : l'écran final de relance ne rend pas l'adresse persistée complète (${expectedUrl}).`);
    // Une relance qui reposerait une question d'administration ou de réseau
    // aurait dérivé hors du mode relance : c'est exactement ce que ce scénario
    // doit exclure, pas seulement constater l'absence de rotation.
    for (const question of [
      "Nom de l'organisation",
      'Courriel de connexion',
      'Prénom de l\'administrateur',
      'Nom de l\'administrateur',
      'Adresse ou nom LAN servi',
      "Adresse d'écoute sur l'hôte",
      'Port HTTPS publié',
      'Port HTTP de redirection',
    ]) {
      if (run.output.includes(question)) throw new Error(`Cycle Linux : la relance par l'assistant a reposé une question (${question}).`);
    }
  }
  function operation(name: string, args: string[] = []) {
    return invoke('bash', [path.join(packageRoot, 'deploy/linux/bin', name), '--state-dir', instanceDir, ...args]);
  }
  function operationalCompose(args: string[], input?: string) {
    return invoke('bash', ['-c', 'source "$1"; TEMPO_STATE_DIR="$2"; state_load >/dev/null; state_export; shift 2; compose "$@"', 'lifecycle', path.join(packageRoot, 'deploy/linux/lib/common.sh'), instanceDir, ...args], input);
  }
  function state() { return JSON.parse(readFileSync(path.join(instanceDir, 'instance.json'), 'utf8')); }
  function databaseFingerprint() {
    const digest = createHash('sha256');
    for (const name of ['prod', 'dev', 'staging']) {
      // Comptes, empreintes choisies, autorité et sessions doivent rester
      // inchangés. Les AuditEvent supplémentaires d'exploitation sont permis.
      const sql = 'SELECT row_to_json(t) FROM (SELECT id,name,slug FROM "Organization" ORDER BY id) t; SELECT row_to_json(t) FROM (SELECT id,email,"passwordHash","identitySubjectId","isSuperAdmin",status FROM "User" ORDER BY id) t; SELECT row_to_json(t) FROM (SELECT * FROM "Session" ORDER BY id) t; SELECT row_to_json(t) FROM (SELECT * FROM "IdentitySubject" ORDER BY id) t;';
      digest.update(operationalCompose(['exec', '-T', 'postgres', 'psql', '-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-U', 'tempo_operator', '-d', `tempo_${name}_test`, '-f', '-'], sql));
    }
    return digest.digest('hex');
  }
  function fingerprint() {
    const digest = createHash('sha256').update(databaseFingerprint());
    for (const name of ['prod', 'dev', 'staging']) digest.update(operationalCompose(['exec', '-T', `tempo-${name}`, 'cat', '/app/uploads/lifecycle-proof.txt']));
    return digest.digest('hex');
  }
  function configFingerprint() {
    const digest = createHash('sha256');
    for (const file of readdirSync(path.join(instanceDir, 'secrets')).sort()) {
      const full = path.join(instanceDir, 'secrets', file);
      if (statSync(full).isFile()) digest.update(file).update(readFileSync(full));
    }
    digest.update(readFileSync(path.join(instanceDir, 'caddy', 'root.crt')));
    return digest.digest('hex');
  }
  function assertNoPublishedPorts() {
    const ids = operationalCompose(['ps', '-q']).trim().split(/\s+/).filter(Boolean);
    expect(ids).toHaveLength(5);
    for (const id of ids) {
      const info = JSON.parse(invoke('docker', ['inspect', id]))[0];
      expect(info.Config.Labels['com.docker.compose.project']).toBe(instanceProject);
      expect(Object.values(info.HostConfig.PortBindings ?? {}).flat()).toHaveLength(0);
    }
  }
  async function proveLogin() {
    const { chromium, expect: browserExpect } = await import('@playwright/test');
    const browser = await chromium.launch({ executablePath: process.env.TEMPO_TEST_CHROME ?? '/usr/bin/google-chrome', headless: true, args: [`--host-resolver-rules=MAP tempo.test ${publicIp}`, '--no-proxy-server', '--no-sandbox'] });
    try {
      const context = await browser.newContext({ baseURL: 'https://tempo.test', ignoreHTTPSErrors: true });
      const page = await context.newPage();
      await page.goto('/login');
      await page.getByLabel('Adresse email').fill('admin@lifecycle.test');
      await page.getByLabel('Mot de passe', { exact: true }).fill(chosenPassword);
      await page.getByRole('button', { name: 'Se connecter' }).click();
      await page.waitForURL('**/accueil', { timeout: 60_000 });
      await browserExpect(page.getByRole('main')).toBeVisible();
      const session = (await context.cookies()).find((cookie) => cookie.name === 'tempo_prod_session');
      expect(Boolean(session?.secure && session.httpOnly)).toBe(true);
      await context.close();
    } finally { await browser.close(); }
  }

  beforeAll(() => {
    packageRoot = process.env.TEMPO_INSTALL_PACK_ROOT ?? '';
    if (!path.isAbsolute(packageRoot) || !existsSync(path.join(packageRoot, 'MANIFEST.json'))) throw new Error('TEMPO_INSTALL_PACK_ROOT doit être une archive complète extraite.');
    if (process.platform !== 'linux') throw new Error('Cycle Linux réservé à un hôte Linux autorisé.');
    ownedRoot = mkdtempSync(path.join(tmpdir(), 'tempo-installer-lifecycle-'));
    instanceDir = path.join(ownedRoot, 'instance_test');
    if (INSTALL_VIA_MENU && INSTALL_SINGLE_FILE) {
      launcherTemp = path.join(ownedRoot, 'launcher-temp');
      mkdirSync(launcherTemp, { mode: 0o700 });
    }
    if (INSTALL_VIA_WIZARD) {
      // Même archive, même installateur, même profil jetable : seule la saisie
      // passe par l'assistant en terminal.
      installThroughAssistant();
    } else {
      invoke('bash', [path.join(packageRoot, 'install-tempo.sh'), '--state-dir', instanceDir, '--pack-root', packageRoot, '--disposable-test', '--non-interactive', '--skip-docker-install', '--organization', 'lifecycle-pack', '--admin-email', 'admin@lifecycle.test', '--admin-first-name', 'Admin', '--admin-last-name', 'Validation']);
    }
    const installed = state();
    instanceId = installed.instanceId;
    instanceProject = installed.project;
    expect(installed.status).toBe('pret');
    expect(installed.profile).toBe('disposable-test');
    const postgres = operationalCompose(['ps', '-q', 'postgres']).trim();
    const info = JSON.parse(invoke('docker', ['inspect', postgres]))[0];
    publicIp = Object.values(info.NetworkSettings.Networks as Record<string, { IPAddress: string }>)[0].IPAddress;
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(publicIp)) throw new Error('IP privée du namespace introuvable.');
    chosenPassword = invoke('openssl', ['rand', '-hex', '24']).trim();
  }, 1_200_000);

  afterAll(() => {
    if (!instanceDir || !existsSync(path.join(instanceDir, 'instance.json'))) return;
    const installed = state();
    if (installed.profile !== 'disposable-test' || readFileSync(path.join(instanceDir, '.disposable-test'), 'utf8').trim() !== installed.instanceId || !instanceDir.endsWith('_test')) throw new Error('Nettoyage refusé : propriétaire de la fixture non confirmé.');
    const volumes = ['pgdata', 'uploads_prod', 'uploads_dev', 'uploads_staging', 'caddy_data', 'caddy_config'];
    for (const suffix of volumes) {
      const volume = `${installed.volumePrefix}_${suffix}`;
      const result = spawnSync('docker', ['volume', 'inspect', volume], { encoding: 'utf8' });
      if (result.status === 0 && JSON.parse(result.stdout)[0].Labels['com.docker.compose.project'] !== installed.project) throw new Error('Volume étranger : nettoyage refusé.');
    }
    operationalCompose(['down', '--volumes', '--remove-orphans']);
    if (process.env.TEMPO_KEEP_INSTALL_RECEIPTS !== '1') rmSync(ownedRoot, { recursive: true });
  }, 120_000);

  it('a réellement installé la pile sans publier de port et a conservé les gardes', () => {
    assertNoPublishedPorts();
    for (const name of ['prod', 'dev', 'staging']) {
      const content = readFileSync(path.join(instanceDir, 'secrets', `env.${name}`), 'utf8');
      const entries = Object.fromEntries(content.split('\n').filter((line) => line && !line.startsWith('#')).map((line) => { const index = line.indexOf('='); return [line.slice(0, index), line.slice(index + 1)]; }));
      const url = new URL(entries.DATABASE_URL);
      expect(url.hostname).toBe('127.0.0.1');
      expect(url.pathname).toBe(`/tempo_${name}_test`);
      expect(entries.TEMPO_ENV).toBe('dev');
      expect(entries.TEMPO_RESET_ENABLED).toBe('0');
      expect(entries.TEMPO_DISABLED_JOBS).toBe('*');
    }
  });

  it('ouvre les premières sessions hôte puis DEV partagé avec le mot de passe choisi', async () => {
    const { chromium, expect: browserExpect } = await import('@playwright/test');
    const raw = readFileSync(path.join(instanceDir, 'secrets/env.secrets'), 'utf8');
    const initialPassword = raw.split('\n').find((line) => line.startsWith('PROD_ADMIN_PASSWORD='))!.slice('PROD_ADMIN_PASSWORD='.length);
    const browser = await chromium.launch({ executablePath: process.env.TEMPO_TEST_CHROME ?? '/usr/bin/google-chrome', headless: true, args: [`--host-resolver-rules=MAP tempo.test ${publicIp}`, '--no-proxy-server', '--no-sandbox'] });
    try {
      const host = await browser.newContext({ baseURL: 'https://tempo.test', ignoreHTTPSErrors: true });
      const page = await host.newPage();
      await page.goto('/login');
      await page.getByLabel('Adresse email').fill('admin@lifecycle.test');
      await page.getByLabel('Mot de passe', { exact: true }).fill(initialPassword);
      await page.getByRole('button', { name: 'Se connecter' }).click();
      await page.waitForURL('**/mot-de-passe-provisoire', { timeout: 60_000 });
      await page.getByLabel('Mot de passe actuel').fill(initialPassword);
      await page.getByLabel('Nouveau mot de passe').fill(chosenPassword);
      await page.getByLabel('Confirmer').fill(chosenPassword);
      await page.getByRole('button', { name: 'Choisir mon mot de passe' }).click();
      await page.waitForURL('**/accueil', { timeout: 60_000 });
      const dev = await browser.newContext({ baseURL: 'https://tempo.test', ignoreHTTPSErrors: true });
      await dev.addCookies([{ name: 'tempo_runtime', value: 'dev', domain: 'tempo.test', path: '/', secure: true, httpOnly: true, sameSite: 'Strict' }]);
      const devPage = await dev.newPage();
      await devPage.goto('/login');
      await devPage.getByLabel('Adresse email').fill('admin@lifecycle.test');
      await devPage.getByLabel('Mot de passe', { exact: true }).fill(chosenPassword);
      await devPage.getByRole('button', { name: 'Se connecter' }).click();
      await devPage.waitForURL('**/accueil', { timeout: 60_000 });
      await browserExpect(devPage.getByRole('main')).toBeVisible();
      expect(Boolean((await dev.cookies()).find((cookie) => cookie.name === 'tempo_dev_session' && cookie.secure && cookie.httpOnly))).toBe(true);
      for (const name of ['prod', 'dev', 'staging']) operationalCompose(['exec', '-T', `tempo-${name}`, 'sh', '-c', 'cat > /app/uploads/lifecycle-proof.txt'], `owned-${instanceId}-${name}\n`);
      originalFingerprint = fingerprint();
      originalFiles = configFingerprint();
    } finally { await browser.close(); }
  }, 240_000);

  it('relance le véritable installateur sans rotation des comptes, sessions ou secrets', () => {
    // Sous opt-in assistant, la relance passe par le MÊME point d'entrée que
    // l'installation, en terminal, sur l'état persisté après le changement
    // volontaire de mot de passe. Sans opt-in, la CLI est exercée telle quelle.
    if (INSTALL_VIA_WIZARD) relaunchThroughAssistant();
    else operation('install-tempo.sh', ['--pack-root', packageRoot, '--disposable-test', '--non-interactive', '--skip-docker-install']);
    expect(fingerprint()).toBe(originalFingerprint);
    expect(configFingerprint()).toBe(originalFiles);
    assertNoPublishedPorts();
  }, 1_200_000);

  it('recrée les conteneurs en conservant les données et les connexions', async () => {
    operationalCompose(['down']);
    operationalCompose(['up', '-d']);
    operation('tempo-health.sh');
    const postgres = operationalCompose(['ps', '-q', 'postgres']).trim();
    const info = JSON.parse(invoke('docker', ['inspect', postgres]))[0];
    publicIp = Object.values(info.NetworkSettings.Networks as Record<string, { IPAddress: string }>)[0].IPAddress;
    expect(fingerprint()).toBe(originalFingerprint);
    expect(configFingerprint()).toBe(originalFiles);
    await proveLogin();
  }, 300_000);

  it('sauvegarde, restaure réellement les trois bases et volumes puis permet la connexion', async () => {
    const bundle = path.join(instanceDir, 'backups', 'lifecycle');
    const before = fingerprint();
    operation('tempo-backup.sh', ['--dest', bundle]);
    operation('tempo-restore.sh', ['--from', bundle, '--disposable', '--env', 'all']);
    const capturedDatabases = databaseFingerprint();
    for (const name of ['prod', 'dev', 'staging']) {
      const count = operationalCompose(['exec', '-T', 'postgres', 'psql', '-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-U', 'tempo_operator', '-d', `tempo_${name}_test`, '-f', '-'],
        `WITH changed AS (UPDATE "Organization" SET name='Validation restauration ${name}' WHERE slug='lifecycle-pack' RETURNING id) SELECT count(*) FROM changed;`);
      expect(count.trim(), 'exactement le tenant possédé doit être modifié dans chaque base jetable').toBe('1');
    }
    expect(databaseFingerprint() !== capturedDatabases, 'les données doivent réellement diverger de la sauvegarde avant restauration').toBe(true);
    for (const name of ['prod', 'dev', 'staging']) operationalCompose(['exec', '-T', `tempo-${name}`, 'sh', '-c', 'printf changed > /app/uploads/lifecycle-proof.txt']);
    operation('tempo-restore.sh', ['--from', bundle, '--env', 'all', '--confirm-instance', instanceId]);
    expect(fingerprint()).toBe(before);
    expect(configFingerprint()).toBe(originalFiles);
    operation('tempo-health.sh');
    await proveLogin();
    assertNoPublishedPorts();
  }, 600_000);

  it.skipIf(!process.env.TEMPO_INSTALL_UPDATE_PACKAGE)('met réellement à jour depuis une seconde archive puis revient à la release initiale', () => {
    const candidate = process.env.TEMPO_INSTALL_UPDATE_PACKAGE!;
    if (!path.isAbsolute(candidate) || !existsSync(path.join(candidate, 'MANIFEST.json'))) throw new Error('TEMPO_INSTALL_UPDATE_PACKAGE doit être une seconde archive complète extraite.');
    if (!existsSync(updateTestFile)) throw new Error('Harnais enfant update/rollback absent.');
    const beforeData = fingerprint();
    const beforeConfig = configFingerprint();
    const beforeRelease = state().release;
    // Fichier enfant exact, opt-ins du parent fermés : aucune récursion ni
    // seconde installation. afterAll reste l'unique propriétaire du nettoyage.
    // Node courant + CLI Vitest résolue : pas de gestionnaire de paquets, donc
    // aucune réinstallation ni purge de « node_modules » partagés.
    const child = updateChildInvocation(vitestCliPath(), updateTestFile);
    invoke(child.command, child.args, undefined,
      updateChildEnvironment(operatorEnv(), instanceDir, candidate));
    operation('tempo-health.sh');
    expect(fingerprint() === beforeData, 'comptes, sessions, bases et fichiers doivent survivre à update/rollback').toBe(true);
    expect(configFingerprint() === beforeConfig, 'secrets et CA doivent rester identiques').toBe(true);
    expect(state().release.sourceSha).toBe(beforeRelease.sourceSha);
    expect(state().release.imageId).toBe(beforeRelease.imageId);
    assertNoPublishedPorts();
  }, 3_900_000);
});


describe('diagnostic public borné du cycle d’installation', () => {
  it('borne l’enfant à son unique opt-in sans relancer le parent', () => {
    const child = updateChildEnvironment({ NODE_ENV: 'test', RUN_LINUX_INSTALL_TESTS: '1', RUN_LINUX_DOCKER_TESTS: '1', RUN_LINUX_BROWSER_TESTS: '1', TEMPO_INSTALL_UPDATE_PACKAGE: '/candidate' }, '/owned/instance_test', '/candidate');
    expect(child.RUN_LINUX_UPDATE_TESTS).toBe('1');
    expect(child.TEMPO_UPDATE_TEST_STATE).toBe('/owned/instance_test');
    expect(child.TEMPO_UPDATE_TEST_PACKAGE).toBe('/candidate');
    expect(child.RUN_LINUX_INSTALL_TESTS).toBe('0');
    expect(child.RUN_LINUX_DOCKER_TESTS).toBe('0');
    expect(child.RUN_LINUX_BROWSER_TESTS).toBe('0');
    expect(child.TEMPO_INSTALL_UPDATE_PACKAGE).toBe('');
    expect(child.TEMPO_ALLOW_DISPOSABLE_TEST).toBe('1');
  });
  it('construit l’enfant sur le Node courant et la CLI Vitest résolue, sans gestionnaire', () => {
    const cli = vitestCliPath();
    expect(path.isAbsolute(cli)).toBe(true);
    expect(path.basename(cli)).toBe('vitest.mjs');

    const invocation = updateChildInvocation(cli, UPDATE_TEST_FILE);
    expect(invocation.command).toBe(process.execPath);
    expect(invocation.args).toEqual([cli, 'run', UPDATE_TEST_FILE]);

    // Aucun gestionnaire de paquets : c'est précisément « pnpm exec » qui, avant
    // d'exécuter le fichier, veut réinstaller et refuse de purger sans TTY.
    // La comparaison porte sur l'exécutable, pas sur une sous-chaîne du chemin :
    // « node_modules/.pnpm/… » est un nom de répertoire légitime et ne dit rien
    // de ce qui est lancé.
    const executable = path.basename(invocation.command);
    for (const manager of ['pnpm', 'npm', 'yarn', 'corepack', 'npx']) {
      expect(executable === manager, `gestionnaire lancé : ${executable}`).toBe(false);
    }
    expect(executable).toBe(path.basename(process.execPath));
    // Le parent ne peut pas être relancé par son propre enfant.
    expect(invocation.args.some((argument) => argument.includes('linux-deployment-package.test.ts'))).toBe(false);
  });
  it('refuse une invocation enfant détournée plutôt que de la laisser passer', () => {
    const cli = vitestCliPath();
    expect(() => updateChildInvocation(cli, 'tests/integration/linux-update-rollback.test.ts')).toThrow();
    expect(() => updateChildInvocation(cli, path.join(ROOT, 'tests/integration/linux-deployment-package.test.ts'))).toThrow();
    expect(() => updateChildInvocation('vitest.mjs', UPDATE_TEST_FILE)).toThrow();

    const expected = updateChildInvocation(cli, UPDATE_TEST_FILE);
    expect(isUpdateChildInvocation(expected.command, expected.args)).toBe(true);
    // L'ancienne forme, et toute dérive, ne doivent plus être reconnues.
    expect(isUpdateChildInvocation('pnpm', ['exec', 'vitest', 'run', UPDATE_TEST_FILE])).toBe(false);
    expect(isUpdateChildInvocation(process.execPath, [cli, 'run', 'other.test.ts'])).toBe(false);
    expect(isUpdateChildInvocation(process.execPath, [cli, 'run', UPDATE_TEST_FILE, '--no-color'])).toBe(false);
    expect(isUpdateChildInvocation('node', [cli, 'run', UPDATE_TEST_FILE])).toBe(false);
  });
  it('expurge les secrets connus, leurs formes échappées, URLs PG et cookies', () => {
    const synthetic = 'Synthétique-Secret+/=123456789';
    const output = publicInstallDiagnostic([
      'bootstrap: configuration refusée',
      synthetic, encodeURIComponent(synthetic), JSON.stringify(synthetic).slice(1, -1),
      'postgresql://operator:unknown-password@127.0.0.1:5432/tempo_prod_test',
      'Set-Cookie: session=unknown-cookie; Secure; HttpOnly',
      '{"cookie":"another-cookie","authorization":"Bearer synthetic-bearer"}',
    ].join('\n'), [synthetic]);
    expect(output).toContain('bootstrap: configuration refusée');
    for (const forbidden of [synthetic, encodeURIComponent(synthetic), 'unknown-password', 'unknown-cookie', 'another-cookie', 'synthetic-bearer']) expect(output.includes(forbidden)).toBe(false);
  });
  it('expurge avant de limiter la sortie et conserve la cause récente', () => {
    const secret = 'synthetic-very-long-secret-marker';
    const output = publicInstallDiagnostic('x'.repeat(30_000) + secret + '\nhealth: proxy absent', [secret]);
    expect(output.length).toBeLessThanOrEqual(16_384);
    expect(output.includes(secret)).toBe(false);
    expect(output).toContain('health: proxy absent');
  });
});

// ── Proxy : accès par adresse IPv4 directe, donc SANS SNI ─────────────────────
// Un client qui joint l'instance par son adresse IP ne met AUCUN nom dans
// l'extension TLS. Sans « default_sni », Caddy ne voit que l'adresse locale du
// conteneur, ne choisit aucun certificat du site et la poignée échoue (code
// curl 35, « internal error ») : l'installation standard par IP était inutilisable,
// tandis que le profil jetable, servi par le nom « tempo.test », envoyait un SNI
// et ne rencontrait jamais le problème. Preuve root : LINUX-REVIEW21-IP-TLS-CONTROL.json
// et LINUX-REVIEW21-LAN-PROXY-PROOF.json.
//
// Portée volontairement bornée : AUCUNE base créée, AUCUN réseau créé, AUCUN port
// publié sur l'hôte. Caddy tourne avec « --network none » (seule la boucle locale
// existe) et le client curl — pris dans l'image construite par le pack, jamais un
// tirage au hasard — partage son espace de noms réseau. Rien ici ne lit un secret,
// un rôle élevé ou une donnée prod/staging.
describe.skipIf(!ENABLED)('proxy Caddy : accès par adresse IPv4 sans SNI', () => {
  const PROBE_ID = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const CADDY_NAME = `tempo-caddy-probe-${PROBE_ID}`;
  const PROBE_LABEL = `tempo.caddy.probe=${PROBE_ID}`;
  const LAN_IP = '192.168.1.50';
  const CADDYFILE = path.join(PACK, 'compose', 'caddy', 'Caddyfile');
  let probeDir = '';
  let started = false;
  let clientSequence = 0;

  function docker(args: string[]) {
    const result = spawnSync(dockerBin, args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    return { ok: result.status === 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '', status: result.status ?? 1 };
  }

  function removeOwnedContainer(name: string) {
    const inspected = docker(['inspect', name]);
    if (!inspected.ok) {
      expect(inspected.stderr).toMatch(/no such (?:object|container)/i);
      return;
    }
    const info = JSON.parse(inspected.stdout)[0] as { Config: { Labels: Record<string, string> } };
    expect(info.Config.Labels['tempo.caddy.probe'], 'suppression limitée au conteneur détenu').toBe(PROBE_ID);
    const removed = docker(['rm', '-f', '-v', name]);
    expect(removed.ok, removed.stderr).toBe(true);
  }

  // Le fichier d'environnement du proxy est produit par le VRAI render_proxy_env,
  // avec l'hôte IPv4 de l'exploitant : c'est la chaîne complète état → rendu →
  // conteneur qui est jouée, pas une reconstitution du rendu par le harnais.
  function renderProxyEnv(): string {
    probeDir = mkdtempSync(path.join(tmpdir(), 'tempo-caddy-probe-'));
    const script = [
      'set -euo pipefail',
      `source '${path.join(PACK, 'lib', 'common.sh')}'`,
      `source '${path.join(PACK, 'lib', 'render.sh')}'`,
      'export TEMPO_PROFILE=standard',
      `export TEMPO_LAN_HOST='${LAN_IP}'`,
      'export TEMPO_HTTPS_PORT=443',
      'export TEMPO_HTTP_PORT=80',
      `render_proxy_env '${path.join(probeDir, 'env.proxy')}'`,
    ].join('\n');
    const rendered = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
    if (rendered.status !== 0) throw new Error(`rendu env.proxy impossible : ${(rendered.stderr ?? '').slice(-500)}`);
    // Le vrai rendu remet le parent en 0700. Après lui seulement, rendre la CA
    // publique traversable au client ; env.proxy conserve son mode 0600.
    chmodSync(probeDir, 0o755);
    return path.join(probeDir, 'env.proxy');
  }

  function curlProbe(args: string[]) {
    const name = `${CADDY_NAME}-curl-${++clientSequence}`;
    try {
      return docker(['run', '--rm', '--name', name, '--label', PROBE_LABEL,
        '--network', `container:${CADDY_NAME}`, '--cpus', '1', '--memory', '128m', '--pids-limit', '64',
        '-v', `${probeDir}:/probe:ro`, '--entrypoint', 'curl', TEST_IMAGE,
        '--silent', '--show-error', '--connect-timeout', '3', '--max-time', '5', '--noproxy', '*', ...args]);
    } finally {
      // Même si le processus docker client expire, sa ressource détenue est retirée.
      removeOwnedContainer(name);
    }
  }

  beforeAll(() => {
    expect(TEST_IMAGE, 'TEMPO_TEST_IMAGE requis : le client curl vient de l’image construite par le pack').toMatch(/\S/);
    const envFile = renderProxyEnv();
    expect(docker(['inspect', CADDY_NAME]).ok, 'le nom de preuve doit être libre').toBe(false);
    started = true;
    const launched = docker(['run', '-d', '--name', CADDY_NAME, '--label', PROBE_LABEL, '--network', 'none',
      '--cpus', '1', '--memory', '256m', '--pids-limit', '128',
      '--tmpfs', '/data:rw,size=32m', '--tmpfs', '/config:rw,size=8m', '--tmpfs', '/var/log/caddy:rw,size=8m',
      '--env-file', envFile, '-v', `${CADDYFILE}:/etc/caddy/Caddyfile:ro`, lockedRef('caddy')]);
    if (!launched.ok) throw new Error(`démarrage du proxy de preuve impossible : ${launched.stderr.slice(-500)}`);
  }, 180_000);

  afterAll(() => {
    try {
      if (started) removeOwnedContainer(CADDY_NAME);
      const remaining = docker(['ps', '-aq', '--filter', `label=${PROBE_LABEL}`]);
      expect(remaining.ok, remaining.stderr).toBe(true);
      expect(remaining.stdout.trim(), 'aucun conteneur détenu restant').toBe('');
    } finally {
      if (probeDir) rmSync(probeDir, { recursive: true, force: true });
    }
  });

  it('sert un TLS valide contre la CA locale à un client qui n’envoie pas de SNI', () => {
    // Caddy émet sa CA au démarrage. La route interne termine dans le proxy
    // avec 404 : aucun amont ni base n'est nécessaire à cette poignée TLS.
    let handshake = { ok: false, stdout: '', stderr: '' };
    for (let attempt = 0; attempt < 10; attempt += 1) {
      // « docker cp » ne convient pas au tmpfs : seul le certificat PUBLIC sort.
      const cert = docker(['exec', CADDY_NAME, 'cat', '/data/caddy/pki/authorities/local/root.crt']);
      if (cert.ok && cert.stdout.includes('BEGIN CERTIFICATE')) {
        writeFileSync(path.join(probeDir, 'root.crt'), cert.stdout, { mode: 0o644 });
        chmodSync(path.join(probeDir, 'root.crt'), 0o644);
        handshake = curlProbe(['--cacert', '/probe/root.crt', '--resolve', `${LAN_IP}:443:127.0.0.1`,
          '--output', '/dev/null', '--write-out', '%{http_code}', `https://${LAN_IP}/api/internal`]);
        if (handshake.ok && handshake.stdout === '404') break;
      }
      spawnSync('sleep', ['1']);
    }
    expect(handshake.stderr).toBe('');
    expect(handshake.ok, `poignée TLS vers l'IPv4 sans SNI : ${handshake.stderr}`).toBe(true);
    expect(handshake.stdout).toBe('404');
  }, 180_000);

  it('ferme la route interne, protège staging, pose le cookie et redirige le HTTP', () => {
    expect(existsSync(path.join(probeDir, 'root.crt')), 'CA publique du proxy non exportée').toBe(true);
    const resolve = ['--cacert', '/probe/root.crt', '--resolve', `${LAN_IP}:443:127.0.0.1`];

    const internal = curlProbe([...resolve, '--output', '/dev/null', '--write-out', '%{http_code}',
      `https://${LAN_IP}/api/internal/identity/identities/get-status`]);
    expect(internal.stdout, internal.stderr).toBe('404');

    const staging = curlProbe([...resolve, '--output', '/dev/null', '--write-out', '%{http_code}',
      '-H', 'cookie: tempo_runtime=staging', `https://${LAN_IP}/login`]);
    expect(staging.stdout, staging.stderr).toBe('401');

    const selector = curlProbe([...resolve, '-D', '-', '--output', '/dev/null', '--write-out', '%{http_code}',
      '-X', 'POST', '-H', `origin: https://${LAN_IP}`, `https://${LAN_IP}/__tempo/environment/dev`]);
    expect(selector.stdout, selector.stderr).toContain('303');
    expect(selector.stdout.toLowerCase()).toContain('set-cookie: tempo_runtime=dev');
    expect(selector.stdout.toLowerCase()).toContain('httponly');
    expect(selector.stdout.toLowerCase()).toContain('secure');

    // Site HTTP distinct, joint lui aussi par l'IP : la cible doit porter
    // l'Origine publique, sinon le client retombe sur un port fermé.
    const plain = curlProbe(['--resolve', `${LAN_IP}:80:127.0.0.1`, '-D', '-', '--output', '/dev/null',
      '--write-out', '%{http_code}', `http://${LAN_IP}/login`]);
    expect(plain.stdout).toContain('308');
    expect(plain.stdout.toLowerCase()).toContain(`location: https://${LAN_IP}/login`);
  }, 180_000);

  it('ne publie aucun port sur l’hôte', () => {
    const info = JSON.parse(docker(['inspect', CADDY_NAME]).stdout)[0] as {
      NetworkSettings: { Ports: Record<string, unknown[] | null> | null };
      HostConfig: { NetworkMode: string };
    };
    expect(info.HostConfig.NetworkMode).toBe('none');
    expect(Object.values(info.NetworkSettings.Ports ?? {}).flat().filter(Boolean)).toHaveLength(0);
  });
});
