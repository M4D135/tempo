// Lanceur de l'installateur HORS LIGNE : un en-tête bash suivi d'une archive tar.
// Les essais fabriquent de vrais fichiers d'installation miniatures avec le
// gabarit du pack, puis les exécutent. Linux seulement : le lanceur s'appuie sur
// les outils GNU d'un serveur Debian ou Ubuntu (stat -c, setsid).
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const TEMPLATE = path.resolve(__dirname, '../../deploy/linux/launcher/tempo-offline-installer.sh.in');
const VERSION = 'linux-20261125T091534Z-f2c553c';
const SOURCE = 'b'.repeat(40);
const HOST_ARCH = process.arch === 'arm64' ? 'arm64' : 'amd64';
// Installer exige les droits d'administration : le lanceur se relance avec sudo.
// Les parcours d'installation se jouent donc en root (conteneur d'essai), et la
// relance elle-même en simple utilisateur.
const ROOT = process.getuid?.() === 0;
// Ce qui contrôle la charge se joue dans les deux cas : en root par le parcours
// d'installation, sinon par la vérification seule, qui passe par le même code.
const INSTALL_OR_VERIFY = ROOT ? ['--non-interactive'] : ['--verify-bundle'];
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  directories.push(directory);
  return directory;
}

interface Built { file: string; log: string; work: string; header: number; }

// Assemblage identique à scripts/build-linux-offline-bundle.sh : quatre
// marqueurs de taille libre, puis deux tailles complétées de zéros à la longueur
// exacte de leur marqueur, pour que l'en-tête garde sa taille.
function build(options: { architecture?: string; exitCode?: number; taskTool?: string; members?: (payload: string) => string[] } = {}): Built {
  const work = tempDir('tempo-offline-launcher-');
  const payload = path.join(work, 'payload');
  const log = path.join(work, 'appel.log');
  mkdirSync(path.join(payload, 'tempo'), { recursive: true });
  mkdirSync(path.join(payload, 'offline'), { recursive: true });
  writeFileSync(path.join(payload, 'tempo', 'install-tempo.sh'), [
    '#!/usr/bin/env bash',
    `printf 'args=%s\\n' "$*" > '${log}'`,
    `printf 'offline=%s\\n' "\${TEMPO_OFFLINE_DIR:-}" >> '${log}'`,
    `if [ -f "\${TEMPO_OFFLINE_DIR:-/absent}/OFFLINE.json" ]; then printf 'inventaire=present\\n' >> '${log}'; fi`,
    `printf 'lanceur=%s\\n' "\${TEMPO_LAUNCHER_FILE:-}" >> '${log}'`,
    `exit ${options.exitCode ?? 0}`,
    '',
  ].join('\n'), { mode: 0o755 });
  writeFileSync(path.join(payload, 'offline', 'OFFLINE.json'), `${JSON.stringify({ schemaVersion: 1, packVersion: VERSION })}\n`);
  const members = options.members?.(payload) ?? ['tempo/install-tempo.sh', 'offline/OFFLINE.json'];
  const tar = path.join(work, 'payload.tar');
  const packed = spawnSync('tar', ['--format=gnu', '-cf', tar, '-C', payload, ...members], { encoding: 'utf8' });
  expect(packed.status, packed.stderr).toBe(0);
  const body = readFileSync(tar);

  let header = readFileSync(TEMPLATE, 'utf8')
    .replace('@TEMPO_TASK_TOOL@', () => options.taskTool ?? readFileSync(path.join(path.dirname(TEMPLATE), '../bin/tempo-taches.sh'), 'utf8').trimEnd())
    .replace('@TEMPO_BUNDLE_VERSION@', VERSION)
    .replace('@TEMPO_SOURCE_COMMIT@', SOURCE)
    .replace('@TEMPO_ARCHITECTURE@', options.architecture ?? HOST_ARCH)
    .replace('@TEMPO_PAYLOAD_SHA256@', createHash('sha256').update(body).digest('hex'));
  const size = Buffer.byteLength(header, 'utf8');
  const pad = (marker: string, value: number) => String(value).padStart(marker.length, '0');
  header = header
    .replace('@TEMPO_PAYLOAD_BYTES@', pad('@TEMPO_PAYLOAD_BYTES@', body.length))
    .replace('@TEMPO_HEADER_BYTES@', pad('@TEMPO_HEADER_BYTES@', size));
  expect(Buffer.byteLength(header, 'utf8')).toBe(size);
  expect(header).not.toMatch(/@TEMPO_[A-Z_0-9]+@/);
  expect(header.endsWith('__TEMPO_PAYLOAD_BELOW__\n')).toBe(true);

  const file = path.join(work, 'tempo-installer-hors-ligne.sh');
  writeFileSync(file, Buffer.concat([Buffer.from(header, 'utf8'), body]));
  chmodSync(file, 0o755);
  return { file, log, work, header: size };
}

function run(file: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync('bash', [file, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
}

// Dossier de commandes factices placé devant le PATH.
function fakeCommands(commands: Record<string, string>): string {
  const bin = tempDir('tempo-offline-bin-');
  for (const [name, body] of Object.entries(commands)) {
    writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }
  return bin;
}

// PATH réduit aux seuls outils cités : tout le reste, dont sudo, est absent.
function onlyTools(names: string[]): string {
  const bin = tempDir('tempo-offline-outils-');
  for (const name of names) {
    const found = spawnSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
    expect(found, name).not.toBe('');
    symlinkSync(found, path.join(bin, name));
  }
  return bin;
}

function leftovers(parent: string): string[] {
  return readdirSync(parent).filter((name) => name.startsWith('tempo-installer.'));
}

describe.skipIf(process.platform !== 'linux')('lanceur hors ligne : un fichier, une charge vérifiée', () => {
  it('annonce sa version sans rien extraire', () => {
    const built = build();
    const info = run(built.file, ['--bundle-info']);
    expect(info.status, info.stderr).toBe(0);
    expect(info.stdout).toContain(VERSION);
    expect(info.stdout).toContain(`hors ligne, ${HOST_ARCH}`);
    expect(existsSync(built.log)).toBe(false);
  });

  it('lancé par sh, se confie de lui-même à bash', () => {
    const built = build();
    const info = spawnSync('sh', [built.file, '--bundle-info'], { encoding: 'utf8' });
    expect(info.status, info.stderr).toBe(0);
    expect(info.stdout).toContain(VERSION);
    const verified = spawnSync('sh', [built.file, '--verify-bundle'], { encoding: 'utf8', env: { ...process.env, TMPDIR: tempDir('tempo-offline-tmp-') } });
    expect(verified.status, verified.stderr).toBe(0);
    expect(verified.stdout).toContain('Charge vérifiée');
  });

  it('vérifie sa charge sans installer ni laisser de dossier', () => {
    const built = build();
    const scratch = tempDir('tempo-offline-tmp-');
    const verified = run(built.file, ['--verify-bundle'], { TMPDIR: scratch });
    expect(verified.status, verified.stderr).toBe(0);
    expect(verified.stdout).toContain('Charge vérifiée');
    expect(existsSync(built.log)).toBe(false);
    expect(leftovers(scratch)).toEqual([]);
  });

  it.skipIf(!ROOT)('sans option, installe sans rien demander et laisse le dernier mot à l’installateur', () => {
    const built = build();
    const scratch = tempDir('tempo-offline-tmp-');
    const result = run(built.file, [], { TMPDIR: scratch });
    expect(result.status, result.stderr).toBe(0);
    const log = readFileSync(built.log, 'utf8');
    expect(log).toContain('args=--auto\n');
    expect(log).toMatch(new RegExp(`offline=${scratch}/tempo-installer\\.[A-Za-z0-9]+/offline`));
    expect(log).toContain('inventaire=present');
    // L'installateur sait d'où il vient, pour dire comment être relancé.
    expect(log).toContain(`lanceur=${built.file}\n`);
    // Réussite : le lien affiché par l'installateur reste la dernière chose à l'écran.
    expect(result.stdout).not.toContain('Pour reprendre');
    expect(leftovers(scratch)).toEqual([]);
  });

  it.skipIf(!ROOT)('garde le mode sans question quand seuls l’adresse et les ports sont réglés', () => {
    const built = build();
    const result = run(built.file, ['--lan-host', '192.168.1.50', '--https-port', '8443', '--http-port', '8080']);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(built.log, 'utf8')).toContain('args=--auto --lan-host 192.168.1.50 --https-port 8443 --http-port 8080\n');
    expect(result.stdout).not.toContain('Pour reprendre');
  });

  it.skipIf(!ROOT)('dit comment reprendre quand l’installation sans question échoue', () => {
    const built = build({ exitCode: 7 });
    const scratch = tempDir('tempo-offline-tmp-');
    const result = run(built.file, [], { TMPDIR: scratch });
    expect(result.status).toBe(7);
    expect(result.stdout).toContain('Pour reprendre, relancez ce même fichier');
    // « sudo bash … », ou « bash … » sur un serveur sans sudo, où l'exploitant est root.
    expect(result.stdout).toMatch(new RegExp(`^  (sudo )?bash ${built.file}$`, 'm'));
    expect(leftovers(scratch)).toEqual([]);
  });

  it.skipIf(!ROOT)('transmet toute autre option telle quelle, sans imposer le mode sans question', () => {
    const built = build();
    const scratch = tempDir('tempo-offline-tmp-');
    const result = run(built.file, ['--non-interactive', '--state-dir', '/var/lib/essai'], { TMPDIR: scratch });
    expect(result.status, result.stderr).toBe(0);
    const log = readFileSync(built.log, 'utf8');
    expect(log).toContain('args=--non-interactive --state-dir /var/lib/essai\n');
    expect(log).toMatch(new RegExp(`offline=${scratch}/tempo-installer\\.[A-Za-z0-9]+/offline`));
    expect(log).toContain('inventaire=present');
    // Le dossier de travail privé disparaît à la sortie.
    expect(leftovers(scratch)).toEqual([]);
    const menu = build();
    expect(run(menu.file, ['--menu']).status).toBe(0);
    expect(readFileSync(menu.log, 'utf8')).toContain('args=--menu\n');
  });

  it.skipIf(ROOT)('lancé en simple utilisateur, se relance lui-même avec sudo en gardant ses arguments', () => {
    const built = build();
    const sudoLog = path.join(built.work, 'sudo.log');
    const bin = fakeCommands({ sudo: `printf '%s\\n' "$@" > '${sudoLog}'` });
    const scratch = tempDir('tempo-offline-tmp-');
    const result = run(built.file, ['--lan-host', '192.168.1.50'], { PATH: `${bin}:${process.env.PATH ?? ''}`, TMPDIR: scratch });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('relance avec sudo');
    expect(readFileSync(sudoLog, 'utf8').trimEnd().split('\n')).toEqual(['--', 'bash', built.file, '--lan-host', '192.168.1.50']);
    // Rien n'est vérifié, extrait ni exécuté avant d'avoir les droits.
    expect(result.stdout).not.toContain('Vérification du fichier');
    expect(existsSync(built.log)).toBe(false);
    expect(leftovers(scratch)).toEqual([]);
  });

  it.skipIf(ROOT)('sans sudo, dit comment le lancer en root', () => {
    const built = build();
    const bin = onlyTools(['bash', 'sha256sum', 'tar', 'mktemp', 'rm', 'sort', 'uniq', 'tail', 'stat', 'df', 'setsid', 'dirname', 'basename', 'uname']);
    const result = run(built.file, [], { PATH: bin });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('sudo absent');
    expect(result.stderr).toContain(`su -c 'bash ${built.file}'`);
    expect(existsSync(built.log)).toBe(false);
  });

  it('lancé par un motif qui attrape deux fichiers, nomme le plus récent au lieu d’installer', () => {
    const built = build();
    // Ce que le shell fabrique de « bash tempo-installer-hors-ligne-*.sh » avec deux fichiers.
    const older = path.join(built.work, 'tempo-installer-hors-ligne-linux-20261125T162240Z-bbd1ced-amd64.sh');
    const newer = path.join(built.work, 'tempo-installer-hors-ligne-linux-20261125T173247Z-58f50da-amd64.sh');
    const result = run(built.file, [older, newer]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Plusieurs fichiers d’installation sont présents ici');
    expect(result.stderr).toMatch(new RegExp(`Lancez seulement le plus récent : (sudo )?bash ${newer}$`, 'm'));
    expect(result.stderr).not.toContain(`bash ${older}`);
    expect(existsSync(built.log)).toBe(false);
  });

  it('donne son aide aussitôt, sans droits ni vérification', () => {
    const built = build();
    for (const option of ['--help', '-h', '--launcher-help']) {
      const help = run(built.file, [option]);
      expect(help.status, help.stderr).toBe(0);
      expect(help.stdout, option).toContain('installe Tempo et ses douze tâches');
      expect(help.stdout, option).not.toContain('Vérification du fichier');
    }
    expect(existsSync(built.log)).toBe(false);
  });

  it('refuse une charge modifiée, sans rien exécuter', () => {
    const built = build();
    const bytes = readFileSync(built.file);
    bytes[bytes.length - 700] ^= 0xff;
    writeFileSync(built.file, bytes);
    const scratch = tempDir('tempo-offline-tmp-');
    const result = run(built.file, INSTALL_OR_VERIFY, { TMPDIR: scratch });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Charge embarquée corrompue');
    expect(existsSync(built.log)).toBe(false);
    expect(leftovers(scratch)).toEqual([]);
  });

  it('refuse un fichier tronqué', () => {
    const built = build();
    const bytes = readFileSync(built.file);
    writeFileSync(built.file, bytes.subarray(0, bytes.length - 512));
    const result = run(built.file, ['--verify-bundle']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('tronqué ou modifié');
    expect(existsSync(built.log)).toBe(false);
  });

  it('refuse de s’installer sur une autre architecture, mais sait encore se vérifier', () => {
    const built = build({ architecture: HOST_ARCH === 'amd64' ? 'arm64' : 'amd64' });
    // Refus immédiat, avant toute demande de droits : il vaut pour tout utilisateur.
    const install = run(built.file, []);
    expect(install.status).not.toBe(0);
    expect(install.stderr).toContain('même architecture');
    expect(existsSync(built.log)).toBe(false);
    expect(run(built.file, ['--verify-bundle']).status).toBe(0);
  });

  it('refuse un lien symbolique dans la charge, même correctement empreintée', () => {
    const built = build({
      members: (payload) => {
        symlinkSync('/etc/passwd', path.join(payload, 'offline', 'lien'));
        return ['tempo/install-tempo.sh', 'offline/OFFLINE.json', 'offline/lien'];
      },
    });
    const result = run(built.file, INSTALL_OR_VERIFY);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('interdit dans la charge');
    expect(existsSync(built.log)).toBe(false);
  });

  it('refuse un membre hors des dossiers tempo/ et offline/', () => {
    const built = build({
      members: (payload) => {
        mkdirSync(path.join(payload, 'ailleurs'));
        writeFileSync(path.join(payload, 'ailleurs', 'fichier'), 'x');
        return ['tempo/install-tempo.sh', 'offline/OFFLINE.json', 'ailleurs/fichier'];
      },
    });
    const result = run(built.file, INSTALL_OR_VERIFY);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Chemin non sûr');
    expect(existsSync(built.log)).toBe(false);
  });

  it('extrait pack et paquet pour une mise à jour, sans lancer l’installateur', () => {
    const built = build();
    const target = path.join(tempDir('tempo-offline-extrait-'), 'maj');
    const result = run(built.file, ['--extract-to', target]);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(path.join(target, 'tempo', 'install-tempo.sh'))).toBe(true);
    expect(existsSync(path.join(target, 'offline', 'OFFLINE.json'))).toBe(true);
    expect(result.stdout).toContain('tempo-update.sh');
    expect(existsSync(built.log)).toBe(false);
    // Un dossier existant n'est jamais écrasé.
    const again = run(built.file, ['--extract-to', target]);
    expect(again.status).not.toBe(0);
    expect(again.stderr).toContain('existe déjà');
  });

  it('refuse d’être lu depuis un tube', () => {
    const built = build();
    const piped = spawnSync('bash', ['-c', `cat '${built.file}' | bash -s -- --verify-bundle`], { encoding: 'utf8' });
    expect(piped.status).not.toBe(0);
    expect(existsSync(built.log)).toBe(false);
  });
});

// Hors Linux, le gabarit reste contrôlé : marqueurs présents une seule fois,
// charge annoncée par la dernière ligne, aucun téléchargement dans le script.
describe('gabarit du lanceur hors ligne', () => {
  const template = readFileSync(TEMPLATE, 'utf8');

  it('porte chaque marqueur exactement une fois et finit sur l’annonce de la charge', () => {
    for (const marker of ['@TEMPO_BUNDLE_VERSION@', '@TEMPO_SOURCE_COMMIT@', '@TEMPO_ARCHITECTURE@', '@TEMPO_PAYLOAD_SHA256@', '@TEMPO_PAYLOAD_BYTES@', '@TEMPO_HEADER_BYTES@']) {
      expect(template.split(marker).length - 1, marker).toBe(1);
    }
    expect(template.endsWith('exit "$STATUS"\n__TEMPO_PAYLOAD_BELOW__\n')).toBe(true);
  });

  it('limite APT au dépôt du support et exclut les téléchargements réseau', () => {
    expect(template).not.toMatch(/\b(curl|wget|docker pull)\b|https?:\/\//);
    expect(template).toContain('deb [trusted=yes] file:%s ./');
    expect(template).toContain('Dir::Etc::sourcelist=$WORK/apt/sources.list');
    expect(template).toContain('Dir::Etc::sourceparts=/dev/null');
    expect(template.replaceAll('apt-get "${apt_options[@]}"', '')).not.toContain('apt-get');
  });

  it('demande les droits d’administration après les refus immédiats et avant la longue vérification', () => {
    const size = template.indexOf('tronqué ou modifié');
    const architecture = template.indexOf('même architecture');
    const elevation = template.indexOf('exec sudo -- bash "$ORIGINAL_FILE" "$@"');
    const hash = template.indexOf('sha256sum)"');
    expect(size).toBeGreaterThan(-1);
    expect(architecture).toBeGreaterThan(size);
    expect(elevation).toBeGreaterThan(architecture);
    expect(hash).toBeGreaterThan(elevation);
  });

  it('ouvre l’aide aux tâches du fichier sans installation, même hors Linux', () => {
    const file = path.join(tempDir('tempo-taches-'), 'installer.sh');
    const tool = readFileSync(path.join(path.dirname(TEMPLATE), '../bin/tempo-taches.sh'), 'utf8');
    writeFileSync(file, template.replace('@TEMPO_TASK_TOOL@', () => tool.trimEnd()));
    const result = spawnSync('bash', [file, '--taches', '--help'], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('--retablir');
    expect(result.stdout).toContain('--tout-activer');
    expect(result.stdout).toContain('recharge');
  });

  it('installe sans question par défaut et ne garde un autre mode que sur option explicite', () => {
    expect(template).toContain('MODE=auto');
    expect(template).toMatch(/if \[\[ "\$MODE" == auto \]\]; then[^]*?set -- --auto "\$@"/);
    expect(template).toContain('--auto|--lan-host|--https-port|--http-port|--state-dir) ;;');
    expect(template).toContain('export TEMPO_LAUNCHER_FILE="$ORIGINAL_FILE"');
  });

  it('passe la main à bash avant toute syntaxe que sh ne comprend pas', () => {
    const lines = template.split('\n');
    const guard = lines.indexOf('if [ -z "${BASH_VERSION:-}" ]; then exec bash "$0" "$@"; fi');
    expect(guard).toBeGreaterThan(-1);
    // Avant elle : le shebang et des commentaires, rien d'autre.
    expect(lines[0]).toBe('#!/usr/bin/env bash');
    for (const line of lines.slice(1, guard)) expect(line.startsWith('#'), line).toBe(true);
  });

  it('contrôle empreinte, noms et types avant toute extraction', () => {
    const hash = template.indexOf('Charge embarquée corrompue');
    const names = template.indexOf('Chemin non sûr dans la charge');
    const types = template.indexOf('interdit dans la charge');
    const extract = template.indexOf('tar -xpf -');
    expect(hash).toBeGreaterThan(-1);
    expect(names).toBeGreaterThan(hash);
    expect(types).toBeGreaterThan(names);
    expect(extract).toBeGreaterThan(types);
  });
});
