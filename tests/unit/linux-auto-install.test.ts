// Installation SANS QUESTION (deploy/linux/bin/tempo-auto.sh) : ce que le
// fichier d'installation hors ligne fait quand on le lance sans option. Ses
// détections — adresse du serveur, attribution par DHCP, ports déjà pris — sont
// jouées ici telles quelles, avec de fausses commandes « ip » et « ss » ; le
// parcours complet, lui, exige root et un Linux : il se joue dans le conteneur
// d'essai, avec un faux installateur qui consigne ce qu'il reçoit.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const LINUX = path.resolve(__dirname, '../../deploy/linux');
const COMMON = path.join(LINUX, 'lib/common.sh');
const AUTO = path.join(LINUX, 'lib/auto.sh');
const ROOT_ON_LINUX = process.platform === 'linux' && process.getuid?.() === 0;
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  directories.push(directory);
  return directory;
}

// Dossier de commandes factices placé devant le PATH.
function fakeCommands(commands: Record<string, string>): string {
  const bin = tempDir('tempo-auto-bin-');
  for (const [name, body] of Object.entries(commands)) {
    writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }
  return bin;
}

// Appelle une fonction de lib/auto.sh comme le fait tempo-auto.sh.
function call(bin: string, fn: string, ...args: string[]) {
  return spawnSync('/bin/bash', ['-c', `source '${COMMON}'; source '${AUTO}'; "$@"`, 'bash', fn, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
  });
}

const ROUTED = '1.1.1.1 via 192.168.1.1 dev enp1s0 src 192.168.1.50 uid 0 \\n    cache ';
const ADDRESSES = [
  '3: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever preferred_lft forever',
  '4: br-9f3c2a1b7d10    inet 172.18.0.1/16 brd 172.18.255.255 scope global br-9f3c2a1b7d10\\       valid_lft forever preferred_lft forever',
  '5: virbr0    inet 192.168.122.1/24 brd 192.168.122.255 scope global virbr0\\       valid_lft forever preferred_lft forever',
  '2: enp1s0    inet 192.168.250.18/24 metric 100 brd 192.168.250.255 scope global dynamic enp1s0\\       valid_lft 3000sec preferred_lft 3000sec',
  '6: enp7s0    inet 10.20.30.5/24 brd 10.20.30.255 scope global enp7s0\\       valid_lft forever preferred_lft forever',
];

// Faux « ip » : la route sortante, puis la liste des adresses, selon les arguments.
function fakeIp(options: { route?: string; addresses?: string[] }): string {
  const list = (options.addresses ?? []).map((line) => `printf '%s\\n' '${line}'`).join('\n') || ':';
  return fakeCommands({
    ip: [
      'case "$*" in',
      `  '-4 route get 1.1.1.1') ${options.route === undefined ? "echo 'RTNETLINK answers: Network is unreachable' >&2; exit 2" : `printf '%b\\n' '${options.route}'`} ;;`,
      `  '-4 -o addr show scope global'|'-4 -o addr show')`,
      list,
      '  ;;',
      '  *) echo "appel inattendu : $*" >&2; exit 64 ;;',
      'esac',
    ].join('\n'),
  });
}

describe('installation sans question : adresse du serveur', () => {
  it('retient l’adresse par laquelle le serveur sort vers son réseau', () => {
    const result = call(fakeIp({ route: ROUTED, addresses: ADDRESSES }), 'auto_detect_ipv4');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('192.168.1.50');
  });

  it('sans passerelle, retient la première adresse d’une vraie interface, jamais un pont', () => {
    const result = call(fakeIp({ addresses: ADDRESSES }), 'auto_detect_ipv4');
    expect(result.status, result.stderr).toBe(0);
    // docker0, br-… et virbr0 précèdent dans la liste : ils ne sont pas des adresses du LAN.
    expect(result.stdout).toBe('192.168.250.18');
  });

  it('écarte une route qui sort par la boucle locale', () => {
    const result = call(fakeIp({ route: '1.1.1.1 dev lo src 127.0.0.1 uid 0 ', addresses: ADDRESSES.slice(4) }), 'auto_detect_ipv4');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('10.20.30.5');
  });

  it('ne retient rien quand le serveur n’a que des ponts ou une adresse de repli automatique', () => {
    const none = call(fakeIp({
      addresses: [...ADDRESSES.slice(0, 3), '2: enp1s0    inet 169.254.12.7/16 brd 169.254.255.255 scope global enp1s0\\       valid_lft forever preferred_lft forever'],
    }), 'auto_detect_ipv4');
    expect(none.status).not.toBe(0);
    expect(none.stdout).toBe('');
  });

  it('ne devine rien sans la commande ip', () => {
    // PATH réduit à un dossier vide : « ip » est introuvable, comme sur un hôte minimal.
    const result = spawnSync('/bin/bash', ['-c', `source '${COMMON}'; source '${AUTO}'; auto_detect_ipv4`], {
      encoding: 'utf8',
      env: { ...process.env, PATH: tempDir('tempo-auto-vide-') },
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
  });

  it('reconnaît une adresse attribuée par DHCP, et elle seule', () => {
    const bin = fakeIp({ addresses: [...ADDRESSES, '7: enp8s0    inet 192.168.250.180/24 brd 192.168.250.255 scope global enp8s0\\       valid_lft forever preferred_lft forever'] });
    expect(call(bin, 'auto_address_is_dynamic', '192.168.250.18').status).toBe(0);
    // Adresse fixe, puis adresse fixe dont une adresse DHCP est le préfixe, puis adresse inconnue.
    expect(call(bin, 'auto_address_is_dynamic', '10.20.30.5').status).not.toBe(0);
    expect(call(bin, 'auto_address_is_dynamic', '192.168.250.180').status).not.toBe(0);
    expect(call(bin, 'auto_address_is_dynamic', '192.168.250.1').status).not.toBe(0);
  });

  it('valide une adresse ou un nom donnés à la main', () => {
    const bin = fakeIp({});
    for (const accepted of ['192.168.1.50', 'tempo.lan', 'serveur-conges']) {
      expect(call(bin, 'auto_validate_host', accepted).status, accepted).toBe(0);
    }
    for (const refused of ['999.1.1.1', '192.168.1', 'bad host', 'tempo_lan', 'https://tempo.lan']) {
      const result = call(bin, 'auto_validate_host', refused);
      expect(result.status, refused).not.toBe(0);
      expect(result.stderr, refused).toMatch(/invalide/);
    }
  });
});

describe('installation sans question : ports', () => {
  const busy = (port: string) => fakeCommands({
    ss: `if [ "$*" = '-ltnH sport = :${port}' ]; then echo 'LISTEN 0 511 0.0.0.0:${port} 0.0.0.0:*'; fi`,
  });

  it('refuse d’emblée un port déjà pris, en disant quoi faire', () => {
    const result = call(busy('443'), 'auto_check_port', '443', '--https-port', '8443');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Le port 443 est déjà utilisé sur ce serveur');
    expect(result.stderr).toContain('--https-port 8443');
  });

  it('laisse passer un port libre', () => {
    const result = call(busy('443'), 'auto_check_port', '80', '--http-port', '8080');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('ne bloque pas un hôte sans la commande ss', () => {
    const result = spawnSync('/bin/bash', ['-c', `source '${COMMON}'; source '${AUTO}'; auto_check_port 443 --https-port 8443`], {
      encoding: 'utf8',
      env: { ...process.env, PATH: tempDir('tempo-auto-vide-') },
    });
    expect(result.status, result.stderr).toBe(0);
  });
});

describe('installation sans question : place et mémoire', () => {
  const none = () => fakeCommands({});

  it('refuse un disque ou une mémoire qui feraient échouer l’installation en route', () => {
    const disk = call(none(), 'auto_check_resources', '2900', '4000');
    expect(disk.status).not.toBe(0);
    expect(disk.stderr).toContain('Place insuffisante sur ce serveur : 2900 Mo libres');
    const memory = call(none(), 'auto_check_resources', '40000', '1400');
    expect(memory.status).not.toBe(0);
    expect(memory.stderr).toContain('Mémoire insuffisante sur ce serveur : 1400 Mo');
  });

  it('signale sans bloquer un serveur à l’étroit, et se tait sur un serveur à l’aise', () => {
    const tight = call(none(), 'auto_check_resources', '3100', '1990');
    expect(tight.status, tight.stderr).toBe(0);
    expect(tight.stderr).toContain('Moins de 10 Go libres (3100 Mo)');
    expect(tight.stderr).toContain('Moins de 3 Go de mémoire (1990 Mo)');
    // Une machine « 3 Go » annonce un peu moins : elle n'est pas signalée. 4 Go non plus.
    for (const memory of ['2950', '3915']) {
      const roomy = call(none(), 'auto_check_resources', '33000', memory);
      expect(roomy.status, roomy.stderr).toBe(0);
      expect(roomy.stderr, memory).toBe('');
    }
  });

  it('ne bloque jamais sur une mesure illisible', () => {
    const unknown = call(none(), 'auto_check_resources', '', '');
    expect(unknown.status, unknown.stderr).toBe(0);
    expect(unknown.stderr).toBe('');
  });

  it('mesure la place là où Docker écrira, même si son dossier n’existe pas encore', () => {
    const work = tempDir('tempo-auto-df-');
    const bin = fakeCommands({ df: `printf 'Filesystem 1048576-blocks Used Available Capacity Mounted on\\n/dev/vda1 38000 5400 32600 15%% /\\n'; printf '%s\\n' "$*" > '${work}/df.log'` });
    const result = call(bin, 'auto_free_mb', `${work}/absent/docker`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('32600');
    expect(readFileSync(path.join(work, 'df.log'), 'utf8').trim()).toBe(`-Pm ${work}`);
  });

  it('lit la mémoire vive du serveur', () => {
    const file = path.join(tempDir('tempo-auto-mem-'), 'meminfo');
    writeFileSync(file, 'MemTotal:        4009660 kB\nMemFree:          213424 kB\n');
    const result = call(none(), 'auto_memory_mb', file);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('3915');
  });
});

// Parcours complet : une copie du pack dont l'installateur et l'outil d'état
// sont remplacés par des témoins. Root sous Linux seulement — tempo-auto.sh
// refuse tout autre appelant, comme l'installation réelle.
describe.skipIf(!ROOT_ON_LINUX)('installation sans question : parcours', () => {
  function pack(): { root: string; log: string; state: string } {
    const root = tempDir('tempo-auto-pack-');
    const log = path.join(root, 'appel.log');
    cpSync(LINUX, path.join(root, 'deploy/linux'), { recursive: true });
    writeFileSync(path.join(root, 'deploy/linux/bin/install-tempo.sh'), [
      '#!/usr/bin/env bash',
      `printf 'args=%s\\n' "$*" > '${log}'`,
      `printf 'quiet=%s\\n' "\${TEMPO_QUIET:-}" >> '${log}'`,
      `printf 'note=%s\\n' "\${TEMPO_FINAL_NOTE:-}" >> '${log}'`,
      '',
    ].join('\n'), { mode: 0o755 });
    return { root, log, state: path.join(tempDir('tempo-auto-etat-'), 'etat') };
  }

  // Hôte témoin : adresses connues, aucun port pris, 32 Go libres.
  function host(addresses: string[], busyPort?: string): string {
    const bin = fakeIp({ addresses });
    writeFileSync(path.join(bin, 'ss'), `#!/bin/bash\nif [ "$*" = '-ltnH sport = :${busyPort ?? 'aucun'}' ]; then echo LISTEN; fi\n`, { mode: 0o755 });
    writeFileSync(path.join(bin, 'df'), "#!/bin/bash\nprintf 'Filesystem 1048576-blocks Used Available Capacity Mounted on\\n/dev/vda1 38000 5400 32600 15%% /\\n'\n", { mode: 0o755 });
    return bin;
  }

  function auto(root: string, args: string[], bin: string) {
    return spawnSync('bash', [path.join(root, 'deploy/linux/bin/tempo-auto.sh'), '--pack-root', root, ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
    });
  }

  it('sans instance, installe à l’adresse détectée, sur 443 et 80, avec l’assistant de première installation', () => {
    const { root, log, state } = pack();
    const result = auto(root, ['--state-dir', state], host(ADDRESSES));
    expect(result.status, result.stderr).toBe(0);
    const written = readFileSync(log, 'utf8');
    expect(written).toContain(`args=--non-interactive --pack-root ${root} --state-dir ${state} --lan-host 192.168.250.18 --lan-bind 0.0.0.0 --https-port 443 --http-port 80 --first-run-setup\n`);
    expect(written).toContain('quiet=1\n');
    // Adresse reçue par DHCP : signalée, jamais demandée.
    expect(written).toContain('note=  À savoir : l\'adresse 192.168.250.18 a été attribuée automatiquement');
    expect(result.stdout).toContain('aucune question ne sera posée');
  });

  it('respecte l’adresse et les ports donnés, sans note DHCP', () => {
    const { root, log, state } = pack();
    const result = auto(root, ['--state-dir', state, '--lan-host', 'tempo.lan', '--https-port', '8443', '--http-port', '8080'], host(ADDRESSES));
    expect(result.status, result.stderr).toBe(0);
    const written = readFileSync(log, 'utf8');
    expect(written).toContain('--lan-host tempo.lan --lan-bind 0.0.0.0 --https-port 8443 --http-port 8080 --first-run-setup\n');
    expect(written).toContain('note=\n');
  });

  it('s’arrête avant toute installation quand aucune adresse n’est trouvée ou qu’un port est pris', () => {
    const first = pack();
    const none = auto(first.root, ['--state-dir', first.state], host(ADDRESSES.slice(0, 3)));
    expect(none.status).not.toBe(0);
    expect(none.stderr).toContain('Aucune adresse IPv4');
    expect(none.stderr).toContain('--lan-host');
    expect(existsSync(first.log)).toBe(false);

    const second = pack();
    const taken = auto(second.root, ['--state-dir', second.state], host(ADDRESSES, '80'));
    expect(taken.status).not.toBe(0);
    expect(taken.stderr).toContain('Le port 80 est déjà utilisé');
    expect(existsSync(second.log)).toBe(false);
  });

  it('refuse une option inconnue plutôt que de l’ignorer', () => {
    const { root, log, state } = pack();
    const result = auto(root, ['--state-dir', state, '--admin-email', 'a@b.fr'], host(ADDRESSES));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Option inconnue : --admin-email');
    expect(existsSync(log)).toBe(false);
  });

  it('donne son mode d’emploi', () => {
    const { root } = pack();
    const help = auto(root, ['--help'], fakeIp({}));
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain('SANS AUCUNE QUESTION');
    expect(help.stdout).toContain('--lan-host');
    expect(help.stdout).not.toContain('set -Eeuo');
  });
});

describe('installation sans question : entrée du pack', () => {
  it('route --auto vers tempo-auto.sh, avant le menu', () => {
    const entry = readFileSync(path.resolve(__dirname, '../../install-tempo.sh'), 'utf8');
    const auto = entry.indexOf('exec bash "$AUTO" --pack-root "$ROOT" "$@"');
    const menu = entry.indexOf('exec bash "$MENU" --pack-root "$ROOT"');
    expect(auto).toBeGreaterThan(-1);
    expect(menu).toBeGreaterThan(auto);
  });

  it('installe avec l’assistant de première installation et écoute sur tout le réseau local', () => {
    const script = readFileSync(path.join(LINUX, 'bin/tempo-auto.sh'), 'utf8');
    expect(script).toContain('--first-run-setup');
    expect(script).toContain('--lan-bind 0.0.0.0');
    expect(script).toContain('export TEMPO_QUIET=1');
    // Aucune lecture clavier : ni read, ni menu.
    expect(script).not.toMatch(/^\s*read\b/m);
    expect(script).not.toMatch(/\bselect\b|\bwhiptail\b|\bdialog\b/);
  });
});
