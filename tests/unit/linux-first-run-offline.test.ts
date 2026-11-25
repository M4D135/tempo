// Pack Linux — première installation dans le navigateur et installation hors
// ligne : état d'instance, étiquettes locales des images tierces, contrôle du
// paquet embarqué. Tout est joué dans un vrai bash et avec le vrai validateur
// d'état ; Docker n'est jamais appelé ici.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const PACK = path.resolve(__dirname, '../../deploy/linux');
const STATE_VALIDATOR = path.join(PACK, 'bin', 'tempo-state.mjs');
const INSTANCE_ID = 'a1b2c3d4e5f6071829';
const PG_PIN = `postgres:16.15-bookworm@sha256:${'d'.repeat(64)}`;
const CADDY_PIN = `caddy:2-alpine@sha256:${'e'.repeat(64)}`;
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  directories.push(directory);
  return directory;
}

function stateArguments(overrides: Record<string, string | null> = {}): string[] {
  const base: Record<string, string | null> = {
    lanHost: '192.0.2.50',
    lanBind: '0.0.0.0',
    httpsPort: '443',
    httpPort: '80',
    organization: 'tempo',
    adminEmail: 'admin@nova.lan',
    adminFirstName: 'Administrateur',
    adminLastName: 'Tempo',
    devAdminLogin: 'admin',
    authorityUrl: 'http://tempo-prod:3000/api/internal/identity',
    version: 'linux-20261125T091534Z-f2c553c',
    sourceSha: 'b'.repeat(40),
    postgresImage: PG_PIN,
    caddyImage: CADDY_PIN,
    ...overrides,
  };
  return Object.entries(base).filter(([, value]) => value !== null).map(([key, value]) => `${key}=${value}`);
}

function state(...args: string[]) {
  return spawnSync('node', [STATE_VALIDATOR, ...args], { encoding: 'utf8' });
}

const FIRST_RUN = { adminEmail: null, adminFirstName: null, adminLastName: null, adminSetup: 'first-run' };

function shell(script: string, env: Record<string, string> = {}, args: string[] = []) {
  const source = `source '${path.join(PACK, 'lib', 'common.sh')}'; source '${path.join(PACK, 'lib', 'offline.sh')}'; ${script}`;
  return spawnSync('/bin/bash', ['-c', source, 'bash', ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
}

const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');

describe('état d’instance : premier compte créé dans le navigateur', () => {
  it('écrit un état sans identité d’administrateur et le relit', () => {
    const file = path.join(tempDir('tempo-state-'), 'instance.json');
    const created = state('init', file, INSTANCE_ID, ...stateArguments(FIRST_RUN));
    expect(created.status, created.stderr).toBe(0);
    const written = JSON.parse(readFileSync(file, 'utf8'));
    expect(written.adminSetup).toBe('first-run');
    for (const key of ['adminEmail', 'adminFirstName', 'adminLastName']) expect(written).not.toHaveProperty(key);
    expect(state('validate', file).status).toBe(0);
    expect(state('get', file, 'adminSetup').stdout).toBe('first-run');
    // Rien à lire : l'installateur ne connaît pas cette personne.
    const email = state('get', file, 'adminEmail');
    expect(email.status).not.toBe(0);
    expect(email.stdout).toBe('');
  });

  it('refuse une identité d’administrateur dans ce mode, à l’écriture comme à la lecture', () => {
    const directory = tempDir('tempo-state-');
    const refused = state('init', path.join(directory, 'a.json'), INSTANCE_ID, ...stateArguments({ ...FIRST_RUN, adminEmail: 'admin@nova.lan' }));
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("paramètres d'administrateur inattendus");

    const file = path.join(directory, 'b.json');
    expect(state('init', file, INSTANCE_ID, ...stateArguments(FIRST_RUN)).status).toBe(0);
    const tampered = { ...JSON.parse(readFileSync(file, 'utf8')), adminEmail: 'intrus@nova.lan' };
    writeFileSync(file, JSON.stringify(tampered), { mode: 0o600 });
    const reread = state('validate', file);
    expect(reread.status).not.toBe(0);
    expect(reread.stderr).toContain("champs d'administrateur inattendus");
  });

  it('garde valides les instances installées avant ce champ, et les lit comme « installer »', () => {
    const file = path.join(tempDir('tempo-state-'), 'instance.json');
    expect(state('init', file, INSTANCE_ID, ...stateArguments()).status).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('adminSetup');
    expect(state('get', file, 'adminSetup').stdout).toBe('installer');
    expect(state('get', file, 'adminEmail').stdout).toBe('admin@nova.lan');
  });

  it('exige toujours l’identité quand c’est l’installateur qui crée l’administrateur', () => {
    const directory = tempDir('tempo-state-');
    const missing = state('init', path.join(directory, 'a.json'), INSTANCE_ID, ...stateArguments({ adminEmail: null }));
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain('adminEmail');
    const unknown = state('init', path.join(directory, 'b.json'), INSTANCE_ID, ...stateArguments({ adminSetup: 'plus-tard' }));
    expect(unknown.status).not.toBe(0);
  });
});

describe('images tierces d’une instance installée hors ligne', () => {
  it('dérive l’étiquette locale de l’empreinte épinglée, et d’elle seule', () => {
    const result = shell('offline_alias_ref "$1"; printf "\\n"; offline_alias_ref "$2"', {}, [PG_PIN, `ghcr.io/acme/outil:1@sha256:${'a'.repeat(64)}`]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.split('\n')).toEqual([`tempo-pinned/postgres:${'d'.repeat(64)}`, `tempo-pinned/ghcr.io-acme-outil:${'a'.repeat(64)}`]);
    const unpinned = shell('offline_alias_ref "postgres:16"');
    expect(unpinned.status).not.toBe(0);
    expect(unpinned.stdout).toBe('');
  });

  it('ne traduit une référence que pour une instance marquée hors ligne', () => {
    const stateDir = tempDir('tempo-offline-state-');
    const script = 'runtime_image_ref "$1"; printf "\\n"; runtime_image_ref "tempo:abc-123"';
    const online = shell(script, { TEMPO_STATE_DIR: stateDir }, [PG_PIN]);
    expect(online.stdout.split('\n')).toEqual([PG_PIN, 'tempo:abc-123']);
    writeFileSync(path.join(stateDir, 'offline-images'), 'paquet\n');
    const offline = shell(script, { TEMPO_STATE_DIR: stateDir }, [PG_PIN]);
    // L'étiquette locale de l'image applicative n'est jamais traduite.
    expect(offline.stdout.split('\n')).toEqual([`tempo-pinned/postgres:${'d'.repeat(64)}`, 'tempo:abc-123']);
  });

  it('met le Node embarqué devant celui du système, sans doublon dans le PATH', () => {
    const bundle = tempDir('tempo-offline-bundle-');
    mkdirSync(path.join(bundle, 'runtime', 'bin'), { recursive: true });
    writeFileSync(path.join(bundle, 'runtime', 'bin', 'node'), '#!/bin/sh\necho embarque\n', { mode: 0o755 });
    const result = shell('tempo_runtime_path; tempo_runtime_path; command -v node; printf "%s" "$PATH" | tr ":" "\\n" | grep -c "^${TEMPO_OFFLINE_DIR}/runtime/bin$"', { TEMPO_OFFLINE_DIR: bundle });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.split('\n').filter(Boolean)).toEqual([path.join(bundle, 'runtime', 'bin', 'node'), '1']);
  });
});

describe('contrôle du paquet hors ligne avant tout usage', () => {
  const VERSION = 'linux-20261125T091534Z-f2c553c';
  const SHA = 'b'.repeat(40);

  function bundle(manifest: Record<string, unknown> = {}): string {
    const directory = tempDir('tempo-offline-bundle-');
    mkdirSync(path.join(directory, 'images'), { recursive: true });
    writeFileSync(path.join(directory, 'images', 'app.tar.gz'), 'image factice\n');
    writeFileSync(path.join(directory, 'OFFLINE.json'), `${JSON.stringify({
      schemaVersion: 1, packVersion: VERSION, sourceSha: SHA, architecture: 'amd64', node: 'v22.0.0', ...manifest,
    }, null, 2)}\n`);
    seal(directory);
    return directory;
  }

  function seal(directory: string) {
    const lines = ['OFFLINE.json', 'images/app.tar.gz'].map((name) =>
      `${createHash('sha256').update(readFileSync(path.join(directory, name))).digest('hex')}  ./${name}`);
    writeFileSync(path.join(directory, 'SHA256SUMS'), `${lines.join('\n')}\n`);
  }

  function verify(directory: string, architecture = 'amd64') {
    return shell('offline_verify_bundle "$1" "$2" "$3" && printf accepte', { TEMPO_OFFLINE_DIR: directory }, [VERSION, SHA, architecture]);
  }

  it('accepte un paquet intact, du même pack et de la même architecture', () => {
    const result = verify(bundle());
    expect(result.status, plain(result.stderr)).toBe(0);
    expect(result.stdout).toBe('accepte');
  });

  it('refuse un fichier modifié après la fabrication', () => {
    const directory = bundle();
    writeFileSync(path.join(directory, 'images', 'app.tar.gz'), 'image remplacée\n');
    const result = verify(directory);
    expect(result.status).not.toBe(0);
    expect(plain(result.stderr)).toContain('Paquet hors ligne altéré');
  });

  it('refuse un fichier ajouté qui ne figure pas à l’inventaire', () => {
    const directory = bundle();
    writeFileSync(path.join(directory, 'images', 'intrus.tar.gz'), 'x');
    const result = verify(directory);
    expect(result.status).not.toBe(0);
    expect(plain(result.stderr)).toContain('fichier(s) présent(s)');
  });

  it('refuse un lien symbolique', () => {
    const directory = bundle();
    symlinkSync('/etc/passwd', path.join(directory, 'images', 'lien'));
    const result = verify(directory);
    expect(result.status).not.toBe(0);
    expect(plain(result.stderr)).toContain('lien symbolique');
  });

  it('refuse le paquet d’un autre pack ou d’une autre architecture', () => {
    const other = verify(bundle({ packVersion: 'linux-20261101T000000Z-aaaaaaa' }));
    expect(other.status).not.toBe(0);
    expect(plain(other.stderr)).toContain("n'est pas celui de ce pack");
    const arch = verify(bundle(), 'arm64');
    expect(arch.status).not.toBe(0);
    expect(plain(arch.stderr)).toContain('construit pour amd64');
  });

  it('refuse un dossier qui n’est pas un paquet', () => {
    const result = verify(tempDir('tempo-offline-vide-'));
    expect(result.status).not.toBe(0);
    expect(plain(result.stderr)).toContain('Paquet hors ligne incomplet');
  });

  it('lit l’inventaire champ par champ et refuse un champ absent', () => {
    const directory = bundle({ images: { app: { ref: 'tempo-bundle/app:bbbbbbbbbbbb' } } });
    expect(shell('offline_get images.app.ref', { TEMPO_OFFLINE_DIR: directory }).stdout).toBe('tempo-bundle/app:bbbbbbbbbbbb');
    const missing = shell('offline_get images.app.layers', { TEMPO_OFFLINE_DIR: directory });
    expect(missing.status).not.toBe(0);
    expect(missing.stdout).toBe('');
  });
});

describe('installateur : options de première installation et de paquet hors ligne', () => {
  const INSTALLER = path.join(PACK, 'bin', 'install-tempo.sh');

  it('refuse une identité d’administrateur avec --first-run-setup, avant toute mutation', () => {
    const stateDir = path.join(tempDir('tempo-install-'), 'instance');
    const result = spawnSync('bash', [INSTALLER, '--state-dir', stateDir, '--first-run-setup', '--admin-email', 'admin@nova.lan', '--non-interactive'], { encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(plain(result.stderr)).toContain('--first-run-setup');
    expect(spawnSync('test', ['-e', stateDir]).status).not.toBe(0);
  });

  it('refuse un --offline-dir qui ne désigne pas un dossier absolu existant', () => {
    const stateDir = path.join(tempDir('tempo-install-'), 'instance');
    for (const value of ['relatif/offline', '/chemin/inexistant/offline']) {
      const result = spawnSync('bash', [INSTALLER, '--state-dir', stateDir, '--offline-dir', value, '--non-interactive'], { encoding: 'utf8' });
      expect(result.status, value).not.toBe(0);
      expect(plain(result.stderr), value).toContain('--offline-dir');
    }
  });

  it('documente les deux options dans son aide', () => {
    const help = spawnSync('bash', [INSTALLER, '--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--first-run-setup');
    expect(help.stdout).toContain('--offline-dir');
    expect(help.stdout).toContain('--help');
  });
});

// Les outils installés sont appelés par « <état>/current-package/… », un lien
// symbolique vers le pack retenu. L'outil de release se croyait alors importé
// et ne faisait rien, sans erreur : la mise à jour documentée échouait.
describe('outil de release appelé par un lien symbolique', () => {
  it('s’exécute et rend sa valeur, comme par son chemin réel', () => {
    const directory = tempDir('tempo-release-lien-');
    const link = path.join(directory, 'current-package');
    symlinkSync(path.resolve(PACK, '../..'), link);
    const data = path.join(directory, 'valeur.json');
    writeFileSync(data, JSON.stringify({ release: { version: 'linux-essai' } }));
    const direct = spawnSync('node', [path.join(PACK, 'bin', 'tempo-release.mjs'), 'json-get', data, 'release.version'], { encoding: 'utf8' });
    const viaLink = spawnSync('node', [path.join(link, 'deploy', 'linux', 'bin', 'tempo-release.mjs'), 'json-get', data, 'release.version'], { encoding: 'utf8' });
    expect(direct.stdout).toBe('linux-essai');
    expect(viaLink.status, viaLink.stderr).toBe(0);
    expect(viaLink.stdout).toBe('linux-essai');
  });

  it('refuse toujours une commande inconnue, lien ou non', () => {
    const directory = tempDir('tempo-release-lien-');
    const link = path.join(directory, 'current-package');
    symlinkSync(path.resolve(PACK, '../..'), link);
    const result = spawnSync('node', [path.join(link, 'deploy', 'linux', 'bin', 'tempo-release.mjs'), 'commande-inconnue'], { encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Release refused');
  });
});
