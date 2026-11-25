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
function build(options: { architecture?: string; members?: (payload: string) => string[] } = {}): Built {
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
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });
  writeFileSync(path.join(payload, 'offline', 'OFFLINE.json'), `${JSON.stringify({ schemaVersion: 1, packVersion: VERSION })}\n`);
  const members = options.members?.(payload) ?? ['tempo/install-tempo.sh', 'offline/OFFLINE.json'];
  const tar = path.join(work, 'payload.tar');
  const packed = spawnSync('tar', ['--format=gnu', '-cf', tar, '-C', payload, ...members], { encoding: 'utf8' });
  expect(packed.status, packed.stderr).toBe(0);
  const body = readFileSync(tar);

  let header = readFileSync(TEMPLATE, 'utf8')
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

  it('vérifie sa charge sans installer ni laisser de dossier', () => {
    const built = build();
    const scratch = tempDir('tempo-offline-tmp-');
    const verified = run(built.file, ['--verify-bundle'], { TMPDIR: scratch });
    expect(verified.status, verified.stderr).toBe(0);
    expect(verified.stdout).toContain('Charge vérifiée');
    expect(existsSync(built.log)).toBe(false);
    expect(leftovers(scratch)).toEqual([]);
  });

  it('transmet ses arguments au pack, lui désigne le paquet hors ligne, puis nettoie', () => {
    const built = build();
    const scratch = tempDir('tempo-offline-tmp-');
    const result = run(built.file, ['--non-interactive', '--state-dir', '/var/lib/essai'], { TMPDIR: scratch });
    expect(result.status, result.stderr).toBe(0);
    const log = readFileSync(built.log, 'utf8');
    expect(log).toContain('args=--non-interactive --state-dir /var/lib/essai');
    expect(log).toMatch(new RegExp(`offline=${scratch}/tempo-installer\\.[A-Za-z0-9]+/offline`));
    expect(log).toContain('inventaire=present');
    // Le dossier de travail privé disparaît à la sortie.
    expect(leftovers(scratch)).toEqual([]);
  });

  it('refuse une charge modifiée, sans rien exécuter', () => {
    const built = build();
    const bytes = readFileSync(built.file);
    bytes[bytes.length - 700] ^= 0xff;
    writeFileSync(built.file, bytes);
    const scratch = tempDir('tempo-offline-tmp-');
    const result = run(built.file, ['--non-interactive'], { TMPDIR: scratch });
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
    const install = run(built.file, ['--non-interactive']);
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
    const result = run(built.file, ['--non-interactive']);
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
    const result = run(built.file, ['--non-interactive']);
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

  it('ne contient aucune commande de téléchargement', () => {
    expect(template).not.toMatch(/\b(curl|wget|apt-get|docker pull)\b/);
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
