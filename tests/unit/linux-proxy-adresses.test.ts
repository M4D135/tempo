// Adresses du serveur, relais du PC hôte et entrées du certificat
// (deploy/linux/lib/proxy.sh) : les fonctions sont jouées telles quelles, avec
// de fausses commandes « ip », « hostname », « timeout », « systemd-detect-virt »
// et « openssl » placées devant le PATH. Elles passent sur Linux comme sur le
// bash 3.2 du Mac, sans réseau ni droits d'administration.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const LINUX = path.resolve(__dirname, '../../deploy/linux');
const COMMON = path.join(LINUX, 'lib/common.sh');
const PROXY = path.join(LINUX, 'lib/proxy.sh');

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function fakeCommands(record: Record<string, string>): string {
  const bin = tempDir('fakes-');
  for (const [name, body] of Object.entries(record)) {
    const file = path.join(bin, name);
    writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }
  return bin;
}

interface CallOptions {
  bin: string;
  state: string;
  env?: Record<string, string>;
  prelude?: string;
  fn: string;
  args?: string[];
}

function call(options: CallOptions): { status: number | null; stdout: string; stderr: string } {
  const { bin, state, env, prelude, fn, args } = options;
  const result = spawnSync(
    '/bin/bash',
    ['-c', `source '${COMMON}'; source '${PROXY}'; ${prelude ?? ''} "$@"`, 'bash', fn, ...(args ?? [])],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        TEMPO_STATE_DIR: state,
        TEMPO_LAN_HOST: '192.168.1.50',
        TEMPO_HTTPS_PORT: '443',
        TEMPO_HTTP_PORT: '80',
        TEMPO_PROFILE: 'standard',
        LC_ALL: 'C',
        ...env,
      },
    },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function state(): string {
  const dir = tempDir('state-');
  mkdirSync(path.join(dir, 'caddy'), { recursive: true });
  mkdirSync(path.join(dir, 'secrets'), { recursive: true });
  return dir;
}

interface FakeIpOptions {
  addresses?: string[];
  gateway?: string | null;
  mac?: string | null;
  macAfterProbe?: string;
  probed?: string;
}

function fakeIp(options: FakeIpOptions): string {
  const { addresses = [], gateway = null, mac = null, macAfterProbe, probed } = options;
  const addrLines = addresses
    .map((addr) => `2: enp1s0    inet ${addr}/24 brd 192.168.250.255 scope global dynamic enp1s0\\       valid_lft 3000sec preferred_lft 3000sec`)
    .join('\n');
  const gatewayLine = gateway ? `default via ${gateway} dev enp1s0 proto static` : '';
  const macLine = mac ? `${gateway} dev enp1s0 lladdr ${mac} REACHABLE` : '';
  const macAfterProbeLine = macAfterProbe ? `${gateway} dev enp1s0 lladdr ${macAfterProbe} REACHABLE` : '';
  const body = `
if [[ "$1" == "-4" && "$2" == "-o" && "$3" == "addr" && "$4" == "show" && "$5" == "scope" && "$6" == "global" ]]; then
  printf '%s\\n' "${addrLines}"
elif [[ "$1" == "-4" && "$2" == "route" && "$3" == "show" && "$4" == "default" ]]; then
  printf '%s\\n' "${gatewayLine}"
elif [[ "$1" == "neigh" && "$2" == "show" ]]; then
  if [[ -n "${mac ?? ''}" ]]; then
    printf '%s\\n' "${macLine}"
  elif [[ -n "${probed ?? ''}" && -f "${probed ?? ''}" && -n "${macAfterProbe ?? ''}" ]]; then
    printf '%s\\n' "${macAfterProbeLine}"
  fi
else
  echo "ip: commande inconnue: $*" >&2
  exit 64
fi
`.trim();
  return fakeCommands({ ip: body });
}

function fakeTimeout(probedFile: string, logFile: string): string {
  const body = `
if [[ "$2" == "bash" ]]; then
  touch "${probedFile}"
  echo "$*" >> "${logFile}"
  exit 124
else
  shift
  exec "$@"
fi
`.trim();
  return fakeCommands({ timeout: body });
}

function fakeHostname(short: string, full: string): string {
  const body = `
if [[ "$1" == "-f" ]]; then
  printf '%s\\n' "${full}"
else
  printf '%s\\n' "${short}"
fi
`.trim();
  return fakeCommands({ hostname: body });
}

function fakeSystemdDetectVirt(isVm: boolean): string {
  const body = `
if [[ "$1" == "--vm" && "$2" == "--quiet" ]]; then
  exit ${isVm ? 0 : 1}
fi
exit 1
`.trim();
  return fakeCommands({ 'systemd-detect-virt': body });
}

function fakeOpenssl(sanContent: string): string {
  const body = `
printf 'X509v3 Subject Alternative Name: \\n'
printf '    %s\\n' "${sanContent}"
`.trim();
  return fakeCommands({ openssl: body });
}

function buildBin(...bins: string[]): string {
  const merged = tempDir('bin-');
  for (const bin of bins) {
    const entries = readdirSync(bin);
    for (const entry of entries) {
      const src = path.join(bin, entry);
      const dst = path.join(merged, entry);
      copyFileSync(src, dst);
      chmodSync(dst, 0o755);
    }
  }
  return merged;
}

function assertOk(result: { status: number | null; stderr: string }): void {
  expect(result.status, result.stderr).toBe(0);
}

describe('proxy_is_ipv4', () => {
  it('accepte les adresses IPv4 valides', () => {
    const bin = fakeCommands({});
    const st = state();
    const script = `
for addr in "192.168.1.50" "0.0.0.0" "255.255.255.255" "10.0.0.1"; do
  if proxy_is_ipv4 "$addr"; then echo "ok $addr"; else echo "non $addr"; fi
done
`.trim();
    const result = call({ bin, state: st, fn: 'eval', args: [script] });
    assertOk(result);
    expect(result.stdout).toBe('ok 192.168.1.50\nok 0.0.0.0\nok 255.255.255.255\nok 10.0.0.1\n');
  });

  it('refuse les adresses IPv4 invalides', () => {
    const bin = fakeCommands({});
    const st = state();
    const script = `
for addr in "256.1.1.1" "1.2.3" "1.2.3.4.5" "a.b.c.d" "" " 1.2.3.4" "1.2.3.4/24"; do
  if proxy_is_ipv4 "$addr"; then echo "ok [$addr]"; else echo "non [$addr]"; fi
done
`.trim();
    const result = call({ bin, state: st, fn: 'eval', args: [script] });
    assertOk(result);
    expect(result.stdout).toBe(
      'non [256.1.1.1]\nnon [1.2.3]\nnon [1.2.3.4.5]\nnon [a.b.c.d]\nnon []\nnon [ 1.2.3.4]\nnon [1.2.3.4/24]\n',
    );
  });
});

describe('proxy_is_name', () => {
  it('accepte les noms de domaine valides', () => {
    const bin = fakeCommands({});
    const st = state();
    const script = `
for name in "tempo" "tempo.local" "srv-01.entreprise.fr" "xn--tmpo-bpa.fr"; do
  if proxy_is_name "$name"; then echo "ok $name"; else echo "non $name"; fi
done
`.trim();
    const result = call({ bin, state: st, fn: 'eval', args: [script] });
    assertOk(result);
    expect(result.stdout).toBe('ok tempo\nok tempo.local\nok srv-01.entreprise.fr\nok xn--tmpo-bpa.fr\n');
  });

  it('refuse les noms de domaine invalides', () => {
    const bin = fakeCommands({});
    const st = state();
    const label64 = 'a'.repeat(64);
    const name254 = 'a'.repeat(254);
    const script = `
for name in "-abc" "abc-" "a..b" "tempo." "a_b" "1.2.3.4" "999.1.1.1" "${label64}" "${name254}"; do
  if proxy_is_name "$name"; then echo "ok [$name]"; else echo "non [$name]"; fi
done
`.trim();
    const result = call({ bin, state: st, fn: 'eval', args: [script] });
    assertOk(result);
    const lines = result.stdout.trim().split('\n');
    expect(lines.every((l) => l.startsWith('non'))).toBe(true);
  });
});

describe('proxy_format', () => {
  it('retourne 0 quand aucun Caddyfile n\'existe', () => {
    const bin = fakeCommands({});
    const st = state();
    const result = call({ bin, state: st, fn: 'proxy_format' });
    assertOk(result);
    expect(result.stdout).toBe('0');
  });

  it('retourne 2 quand le Caddyfile contient la marque de format', () => {
    const bin = fakeCommands({});
    const st = state();
    const caddyfile = path.join(st, 'caddy', 'Caddyfile');
    writeFileSync(caddyfile, '# tempo-proxy-format: 2\nsome content\n');
    const result = call({ bin, state: st, fn: 'proxy_format' });
    assertOk(result);
    expect(result.stdout).toBe('2');
  });

  it('retourne 1 quand le Caddyfile est dans un ancien format', () => {
    const bin = fakeCommands({});
    const st = state();
    const caddyfile = path.join(st, 'caddy', 'Caddyfile');
    writeFileSync(caddyfile, 'some old content\n');
    const result = call({ bin, state: st, fn: 'proxy_format' });
    assertOk(result);
    expect(result.stdout).toBe('1');
  });
});

describe('proxy_local_addresses', () => {
  it('retient uniquement les adresses des interfaces physiques', () => {
    // Ponts de Docker et de virtualisation, boucle locale et adresse
    // autoconfigurée : aucun poste n'atteint le serveur par elles.
    const addrLines = [
      '1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever',
      '2: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\\       valid_lft forever preferred_lft forever',
      '3: br-9f3c2a1b7d10    inet 172.18.0.1/16 brd 172.18.255.255 scope global br-9f3c2a1b7d10\\       valid_lft forever preferred_lft forever',
      '4: virbr0    inet 192.168.122.1/24 brd 192.168.122.255 scope global virbr0\\       valid_lft forever preferred_lft forever',
      '5: vnet3    inet 10.10.10.1/24 brd 10.10.10.255 scope global vnet3\\       valid_lft forever preferred_lft forever',
      '6: veth1a2b    inet 10.10.20.1/24 brd 10.10.20.255 scope global veth1a2b\\       valid_lft forever preferred_lft forever',
      '7: podman0    inet 10.88.0.1/16 brd 10.88.255.255 scope global podman0\\       valid_lft forever preferred_lft forever',
      '8: enp2s0    inet 169.254.10.20/16 scope global enp2s0\\       valid_lft forever preferred_lft forever',
      '9: enp1s0    inet 192.168.250.18/24 brd 192.168.250.255 scope global dynamic enp1s0\\       valid_lft 3000sec preferred_lft 3000sec',
      '10: wlp3s0    inet 10.20.30.5/24 brd 10.20.30.255 scope global dynamic wlp3s0\\       valid_lft 3000sec preferred_lft 3000sec',
    ].join('\n');

    const body = `
if [[ "$1" == "-4" && "$2" == "-o" && "$3" == "addr" && "$4" == "show" && "$5" == "scope" && "$6" == "global" ]]; then
  printf '%s\\n' "${addrLines}"
else
  echo "ip: commande inconnue: $*" >&2
  exit 64
fi
`.trim();
    const bin = fakeCommands({ ip: body });
    const st = state();
    const result = call({ bin, state: st, fn: 'proxy_local_addresses' });
    assertOk(result);
    expect(result.stdout).toBe('192.168.250.18\n10.20.30.5\n');
  });
});

describe('proxy_declared', () => {
  it('lit les adresses et noms déclarés, en ignorant commentaires et espaces', () => {
    const bin = fakeCommands({});
    const st = state();
    const file = path.join(st, 'caddy', 'adresses.conf');
    writeFileSync(
      file,
      '# commentaire\n\nTempo.Entreprise.FR\n10.0.0.5  # salle B\npas valide!\n300.1.1.1\n',
    );
    const result = call({ bin, state: st, fn: 'proxy_declared' });
    assertOk(result);
    expect(result.stdout).toBe('tempo.entreprise.fr\n10.0.0.5\n');
  });

  it('retourne rien sans fichier de déclaration', () => {
    const bin = fakeCommands({});
    const st = state();
    const result = call({ bin, state: st, fn: 'proxy_declared' });
    assertOk(result);
    expect(result.stdout).toBe('');
  });
});

describe('relais', () => {
  it('extrait les adresses et la passerelle du relais', () => {
    const bin = fakeCommands({});
    const st = state();
    const file = path.join(st, 'caddy', 'relais.conf');
    writeFileSync(file, 'passerelle=10.77.50.1\nadresses=55.54.149.32,172.20.10.2,999.1.1.1\nvu=1700000000\n');
    const addrResult = call({ bin, state: st, fn: 'proxy_relay_addresses' });
    assertOk(addrResult);
    expect(addrResult.stdout).toBe('55.54.149.32\n172.20.10.2\n');

    const relayResult = call({ bin, state: st, fn: 'proxy_trusted_relay' });
    assertOk(relayResult);
    expect(relayResult.stdout).toBe('10.77.50.1');
  });

  it('retourne vide quand le relais n\'a pas les clés attendues', () => {
    const bin = fakeCommands({});
    const st = state();
    const file = path.join(st, 'caddy', 'relais.conf');
    writeFileSync(file, 'essai=1700000000\n');
    const addrResult = call({ bin, state: st, fn: 'proxy_relay_addresses' });
    assertOk(addrResult);
    expect(addrResult.stdout).toBe('');

    const relayResult = call({ bin, state: st, fn: 'proxy_trusted_relay' });
    assertOk(relayResult);
    expect(relayResult.stdout).toBe('');
  });

  it('retourne vide sans fichier de relais', () => {
    const bin = fakeCommands({});
    const st = state();
    const addrResult = call({ bin, state: st, fn: 'proxy_relay_addresses' });
    assertOk(addrResult);
    expect(addrResult.stdout).toBe('');

    const relayResult = call({ bin, state: st, fn: 'proxy_trusted_relay' });
    assertOk(relayResult);
    expect(relayResult.stdout).toBe('');
  });
});

describe('proxy_virtual_gateway', () => {
  it('reconnaît la passerelle virtuelle par son MAC 52:54:00', () => {
    const st = state();
    const bin = buildBin(
      fakeIp({ gateway: '10.77.50.1', mac: '52:54:00:44:d8:68' }),
      fakeCommands({}),
    );
    const result = call({ bin, state: st, fn: 'proxy_virtual_gateway' });
    assertOk(result);
    expect(result.stdout).toBe('10.77.50.1');
  });

  it('reconnaît la passerelle virtuelle par son MAC en majuscules', () => {
    const st = state();
    const bin = buildBin(
      fakeIp({ gateway: '10.77.50.1', mac: '52:54:00:AB:CD:EF' }),
      fakeCommands({}),
    );
    const result = call({ bin, state: st, fn: 'proxy_virtual_gateway' });
    assertOk(result);
    expect(result.stdout).toBe('10.77.50.1');
  });

  const virtualPrefixes = ['08:00:27', '00:50:56', '00:0c:29', '00:05:69', '00:15:5d', '00:16:3e', '00:1c:42'];
  it.each(virtualPrefixes)('reconnaît le préfixe MAC virtuel %s', (prefix) => {
    const st = state();
    const mac = `${prefix}:11:22:33`;
    const bin = buildBin(
      fakeIp({ gateway: '10.77.50.1', mac }),
      fakeCommands({}),
    );
    const result = call({ bin, state: st, fn: 'proxy_virtual_gateway' });
    assertOk(result);
    expect(result.stdout).toBe('10.77.50.1');
  });

  it('ne reconnaît pas une MAC matérielle', () => {
    const st = state();
    const bin = buildBin(
      fakeIp({ gateway: '10.77.50.1', mac: '3c:52:82:11:22:33' }),
      fakeCommands({}),
    );
    const result = call({ bin, state: st, fn: 'proxy_virtual_gateway' });
    assertOk(result);
    expect(result.stdout).toBe('');
  });

  it('retourne vide sans route par défaut', () => {
    const st = state();
    const bin = buildBin(
      fakeIp({ gateway: null }),
      fakeCommands({}),
    );
    const result = call({ bin, state: st, fn: 'proxy_virtual_gateway' });
    assertOk(result);
    expect(result.stdout).toBe('');
  });

  it('ne sonde pas si la MAC est inconnue sans probe', () => {
    const st = state();
    const logFile = path.join(st, 'timeout.log');
    const probedFile = path.join(st, 'probed');
    const bin = buildBin(
      fakeIp({ gateway: '10.77.50.1', mac: null }),
      fakeTimeout(probedFile, logFile),
      fakeCommands({}),
    );
    const result = call({ bin, state: st, fn: 'proxy_virtual_gateway' });
    assertOk(result);
    expect(result.stdout).toBe('');
    expect(existsSync(logFile)).toBe(false);
  });

  it('sonde et reconnaît la passerelle virtuelle après probe sur machine virtuelle', () => {
    const st = state();
    const logFile = path.join(st, 'timeout.log');
    const probedFile = path.join(st, 'probed');
    const bin = buildBin(
      fakeIp({ gateway: '10.77.50.1', mac: null, macAfterProbe: '52:54:00:01:02:03', probed: probedFile }),
      fakeTimeout(probedFile, logFile),
      fakeSystemdDetectVirt(true),
      fakeCommands({}),
    );
    const result = call({ bin, state: st, fn: 'proxy_virtual_gateway', args: ['probe'] });
    assertOk(result);
    expect(result.stdout).toBe('10.77.50.1');
    expect(existsSync(logFile)).toBe(true);
    const logContent = readFileSync(logFile, 'utf8');
    expect(logContent).toContain('bash');
  });

  it('ne sonde pas sur machine physique même avec probe', () => {
    const st = state();
    const logFile = path.join(st, 'timeout.log');
    const probedFile = path.join(st, 'probed');
    const bin = buildBin(
      fakeIp({ gateway: '10.77.50.1', mac: null, macAfterProbe: '52:54:00:01:02:03', probed: probedFile }),
      fakeTimeout(probedFile, logFile),
      fakeSystemdDetectVirt(false),
      fakeCommands({}),
    );
    const result = call({ bin, state: st, fn: 'proxy_virtual_gateway', args: ['probe'] });
    assertOk(result);
    expect(result.stdout).toBe('');
    expect(existsSync(logFile)).toBe(false);
  });
});

describe('proxy_san_wanted', () => {
  it('produit la liste triée des entrées SAN', () => {
    const st = state();
    const hostnameBin = fakeHostname('Tempo-Srv', 'tempo-srv.entreprise.lan');
    const ipBin = fakeIp({ addresses: ['192.168.1.50', '10.20.30.5'] });
    const declaredFile = path.join(st, 'caddy', 'adresses.conf');
    writeFileSync(declaredFile, 'tempo.entreprise.fr\n10.0.0.5\n');
    const relaisFile = path.join(st, 'caddy', 'relais.conf');
    writeFileSync(relaisFile, 'adresses=55.54.149.32\n');
    const bin = buildBin(hostnameBin, ipBin, fakeCommands({}));
    const result = call({ bin, state: st, fn: 'proxy_san_wanted' });
    assertOk(result);

    const expectedEntries = [
      'DNS:tempo-serveur',
      'DNS:tempo-srv',
      'DNS:tempo-srv.entreprise.lan',
      'DNS:tempo.entreprise.fr',
      'IP:10.0.0.5',
      'IP:10.20.30.5',
      'IP:192.168.1.50',
      'IP:55.54.149.32',
    ].sort();

    expect(result.stdout).toBe(expectedEntries.join('\n') + '\n');
  });

  it('ignore le hostname localhost', () => {
    const st = state();
    const hostnameBin = fakeHostname('localhost', 'localhost.localdomain');
    const ipBin = fakeIp({ addresses: ['192.168.1.50'] });
    const bin = buildBin(hostnameBin, ipBin, fakeCommands({}));
    const result = call({ bin, state: st, fn: 'proxy_san_wanted' });
    assertOk(result);
    expect(result.stdout).not.toContain('localhost');
  });
});

describe('proxy_san_next', () => {
  it('garde les entrées existantes du certificat pour une nouvelle adresse', () => {
    const st = state();
    const certFile = path.join(st, 'caddy', 'site.crt');
    writeFileSync(certFile, 'contenu du certificat');
    const opensslBin = fakeOpenssl('DNS:tempo-serveur, IP Address:192.168.1.50, IP Address:172.16.5.5');
    const hostnameBin = fakeHostname('localhost', 'localhost');
    const ipBin = fakeIp({ addresses: ['10.20.30.5'] });
    const bin = buildBin(opensslBin, hostnameBin, ipBin, fakeCommands({}));
    const result = call({ bin, state: st, fn: 'proxy_san_next', args: ['nouvelle adresse : 10.20.30.5'] });
    assertOk(result);
    expect(result.stdout).toContain('IP:172.16.5.5');
    expect(result.stdout).toContain('IP:10.20.30.5');
    expect(result.stdout).toContain('DNS:tempo-serveur');
  });

  it('ne garde que le voulu pour une échéance proche', () => {
    const st = state();
    const certFile = path.join(st, 'caddy', 'site.crt');
    writeFileSync(certFile, 'contenu du certificat');
    const opensslBin = fakeOpenssl('DNS:tempo-serveur, IP Address:192.168.1.50, IP Address:172.16.5.5');
    const hostnameBin = fakeHostname('localhost', 'localhost');
    const ipBin = fakeIp({ addresses: ['10.20.30.5'] });
    const bin = buildBin(opensslBin, hostnameBin, ipBin, fakeCommands({}));
    const result = call({ bin, state: st, fn: 'proxy_san_next', args: ['échéance proche'] });
    assertOk(result);
    expect(result.stdout).not.toContain('172.16.5.5');
    expect(result.stdout).toContain('IP:10.20.30.5');
  });

  it('limite au PROXY_MAX_ENTRIES quand l\'union dépasse', () => {
    const st = state();
    const certFile = path.join(st, 'caddy', 'site.crt');
    writeFileSync(certFile, 'contenu du certificat');
    const opensslBin = fakeOpenssl('DNS:tempo-serveur, IP Address:192.168.1.50, IP Address:172.16.5.5');
    const hostnameBin = fakeHostname('localhost', 'localhost');
    const ipBin = fakeIp({ addresses: ['10.20.30.5'] });
    const bin = buildBin(opensslBin, hostnameBin, ipBin, fakeCommands({}));
    const result = call({
      bin,
      state: st,
      fn: 'proxy_san_next',
      args: ['nouvelle adresse : 10.20.30.5'],
      prelude: 'PROXY_MAX_ENTRIES=3;',
    });
    assertOk(result);
    const lines = result.stdout.trim().split('\n').filter(Boolean);
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(result.stdout).not.toContain('172.16.5.5');
  });

  it('retourne le voulu sans certificat existant', () => {
    const st = state();
    const hostnameBin = fakeHostname('localhost', 'localhost');
    const ipBin = fakeIp({ addresses: ['10.20.30.5'] });
    const bin = buildBin(hostnameBin, ipBin, fakeCommands({}));
    const result = call({ bin, state: st, fn: 'proxy_san_next', args: ['nouvelle adresse : 10.20.30.5'] });
    assertOk(result);
    expect(result.stdout).toContain('IP:10.20.30.5');
    expect(result.stdout).toContain('DNS:tempo-serveur');
  });
});

describe('proxy_fill', () => {
  it('remplace toutes les occurrences du jeton', () => {
    const bin = fakeCommands({});
    const st = state();
    const result = call({ bin, state: st, fn: 'proxy_fill', args: ['a__X__b__X__c', '__X__', '1'] });
    assertOk(result);
    expect(result.stdout).toBe('a1b1c');
  });

  it('préserve les caractères spéciaux dans la valeur', () => {
    const bin = fakeCommands({});
    const st = state();
    const value = '&\\1$HOME*';
    const result = call({ bin, state: st, fn: 'proxy_fill', args: ['a__X__b', '__X__', value] });
    assertOk(result);
    expect(result.stdout).toBe(`a${value}b`);
  });

  it('laisse le texte inchangé si le jeton est absent', () => {
    const bin = fakeCommands({});
    const st = state();
    const result = call({ bin, state: st, fn: 'proxy_fill', args: ['abc', '__X__', '1'] });
    assertOk(result);
    expect(result.stdout).toBe('abc');
  });

  it('retire le jeton si la valeur est vide', () => {
    const bin = fakeCommands({});
    const st = state();
    const result = call({ bin, state: st, fn: 'proxy_fill', args: ['a__X__b', '__X__', ''] });
    assertOk(result);
    expect(result.stdout).toBe('ab');
  });
});

describe('proxy_html', () => {
  it('échappe les caractères HTML', () => {
    const bin = fakeCommands({});
    const st = state();
    const result = call({ bin, state: st, fn: 'proxy_html', args: ['<a href="x">T&C</a>'] });
    assertOk(result);
    expect(result.stdout).toBe('&lt;a href=&quot;x&quot;&gt;T&amp;C&lt;/a&gt;');
  });
});

describe('ports', () => {
  it('génère les URLs sans port explicite pour 443/80', () => {
    const bin = fakeCommands({});
    const st = state();
    const httpsResult = call({ bin, state: st, fn: 'proxy_origin_of', args: ['10.0.0.5'] });
    assertOk(httpsResult);
    expect(httpsResult.stdout).toBe('https://10.0.0.5');

    const httpResult = call({ bin, state: st, fn: 'proxy_http_of', args: ['10.0.0.5'] });
    assertOk(httpResult);
    expect(httpResult.stdout).toBe('http://10.0.0.5');
  });

  it('génère les URLs avec port explicite pour 8443/8080', () => {
    const bin = fakeCommands({});
    const st = state();
    const httpsResult = call({
      bin,
      state: st,
      fn: 'proxy_origin_of',
      args: ['10.0.0.5'],
      env: { TEMPO_HTTPS_PORT: '8443', TEMPO_HTTP_PORT: '8080' },
    });
    assertOk(httpsResult);
    expect(httpsResult.stdout).toBe('https://10.0.0.5:8443');

    const httpResult = call({
      bin,
      state: st,
      fn: 'proxy_http_of',
      args: ['10.0.0.5'],
      env: { TEMPO_HTTPS_PORT: '8443', TEMPO_HTTP_PORT: '8080' },
    });
    assertOk(httpResult);
    expect(httpResult.stdout).toBe('http://10.0.0.5:8080');
  });
});

describe('proxy_reachable_hosts et proxy_best_host', () => {
  it('liste les hôtes atteignables avec relais', () => {
    const st = state();
    const relaisFile = path.join(st, 'caddy', 'relais.conf');
    writeFileSync(relaisFile, 'adresses=55.54.149.32\n');
    const ipBin = fakeIp({ addresses: ['192.168.1.50', '10.20.30.5'] });
    const declaredFile = path.join(st, 'caddy', 'adresses.conf');
    writeFileSync(declaredFile, 'tempo.entreprise.fr\n');
    const bin = buildBin(ipBin, fakeCommands({}));
    const result = call({ bin, state: st, fn: 'proxy_reachable_hosts' });
    assertOk(result);
    const lines = result.stdout.trim().split('\n').filter(Boolean);
    expect(lines).toEqual(['55.54.149.32', '192.168.1.50', '10.20.30.5', 'tempo.entreprise.fr']);

    const bestResult = call({ bin, state: st, fn: 'proxy_best_host' });
    assertOk(bestResult);
    expect(bestResult.stdout).toBe('55.54.149.32');
  });

  it('choisit TEMPO_LAN_HOST comme meilleur sans relais', () => {
    const st = state();
    const ipBin = fakeIp({ addresses: ['192.168.1.50', '10.20.30.5'] });
    const bin = buildBin(ipBin, fakeCommands({}));
    const bestResult = call({ bin, state: st, fn: 'proxy_best_host' });
    assertOk(bestResult);
    expect(bestResult.stdout).toBe('192.168.1.50');
  });

  it('exclut TEMPO_LAN_HOST si ce n\'est plus une adresse locale', () => {
    const st = state();
    const ipBin = fakeIp({ addresses: ['10.20.30.5'] });
    const bin = buildBin(ipBin, fakeCommands({}));
    const result = call({
      bin,
      state: st,
      fn: 'proxy_reachable_hosts',
      env: { TEMPO_LAN_HOST: '192.168.1.99' },
    });
    assertOk(result);
    expect(result.stdout).not.toContain('192.168.1.99');
    expect(result.stdout).toContain('10.20.30.5');

    const bestResult = call({
      bin,
      state: st,
      fn: 'proxy_best_host',
      env: { TEMPO_LAN_HOST: '192.168.1.99' },
    });
    assertOk(bestResult);
    expect(bestResult.stdout).toBe('10.20.30.5');
  });

  it('liste TEMPO_LAN_HOST nom avant les adresses locales', () => {
    const st = state();
    const ipBin = fakeIp({ addresses: ['10.20.30.5'] });
    const bin = buildBin(ipBin, fakeCommands({}));
    const result = call({
      bin,
      state: st,
      fn: 'proxy_reachable_hosts',
      env: { TEMPO_LAN_HOST: 'tempo.local' },
    });
    assertOk(result);
    const lines = result.stdout.trim().split('\n').filter(Boolean);
    expect(lines[0]).toBe('tempo.local');
  });

  it('retombe sur TEMPO_LAN_HOST quand rien d\'autre n\'est disponible', () => {
    const st = state();
    const bin = buildBin(fakeIp({ addresses: [] }));
    const bestResult = call({
      bin,
      state: st,
      fn: 'proxy_best_host',
      env: { TEMPO_LAN_HOST: '192.168.1.99' },
    });
    assertOk(bestResult);
    expect(bestResult.stdout).toBe('192.168.1.99');
  });
});
