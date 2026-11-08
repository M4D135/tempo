import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const PACK = path.resolve(__dirname, '../../deploy/linux');
const directories: string[] = [];
const managedKeys = [
  'TEMPO_SITE_ADDRESS',
  'TEMPO_HTTP_SITE_ADDRESS',
  'TEMPO_DEFAULT_SNI',
  'TEMPO_PUBLIC_ORIGIN',
  'TEMPO_PROD_UPSTREAM',
  'TEMPO_DEV_UPSTREAM',
  'TEMPO_STAGING_UPSTREAM',
] as const;

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function render(file: string, host = '10.0.0.7', port = '8443') {
  return spawnSync('bash', ['-c', `
    source "$REVIEW_PACK/lib/common.sh"
    source "$REVIEW_PACK/lib/render.sh"
    render_proxy_env "$REVIEW_PROXY"
  `], {
    encoding: 'utf8',
    env: {
      ...process.env,
      REVIEW_PACK: PACK,
      REVIEW_PROXY: file,
      TEMPO_LAN_HOST: host,
      TEMPO_HTTPS_PORT: port,
      TEMPO_HTTP_PORT: '8080',
      TEMPO_PROFILE: 'standard',
    },
  });
}

function fixture(host = '10.0.0.7', port = '8443') {
  const directory = mkdtempSync(path.join(tmpdir(), 'tempo-proxy-validation-'));
  directories.push(directory);
  const file = path.join(directory, 'env.proxy');
  const result = render(file, host, port);
  expect(result.status, result.stderr).toBe(0);
  return file;
}

function rejectWithoutRewrite(file: string, content: string, expectedError: string) {
  writeFileSync(file, content, { mode: 0o600 });
  const before = statSync(file);
  const result = render(file);
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain(expectedError);
  expect(readFileSync(file, 'utf8')).toBe(content);
  const after = statSync(file);
  expect(after.mode).toBe(before.mode);
  expect(after.mtimeMs).toBe(before.mtimeMs);
}

describe('validation du fichier proxy conservé à la relance', () => {
  it.each(['10.0.0.7', 'tempo.lan', 'web1.dc2.rack3.lab4.example'])('conserve exactement une configuration valide pour %s', (host) => {
    for (const port of ['443', '8443']) {
      const file = fixture(host, port);
      const content = `${readFileSync(file, 'utf8')}\n# Paramètre d’exploitation conservé\nTEMPO_NONPROD_USER=exploitant\n`;
      writeFileSync(file, content, { mode: 0o600 });
      const before = statSync(file);
      const result = render(file, host, port);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(file, 'utf8')).toBe(content);
      expect(statSync(file).mtimeMs).toBe(before.mtimeMs);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(content).toContain(`TEMPO_DEFAULT_SNI=${host}\n`);
      expect(content).toContain(`TEMPO_SITE_ADDRESS=${host}:443\n`);
      expect(content).toContain(`TEMPO_HTTP_SITE_ADDRESS=${host}:80\n`);
      expect(content).toContain(`TEMPO_PUBLIC_ORIGIN=https://${host}${port === '443' ? '' : `:${port}`}\n`);
    }
  });

  it.each(managedKeys)('refuse une clé absente : %s', (key) => {
    const file = fixture();
    const content = readFileSync(file, 'utf8').split('\n').filter((line) => !line.startsWith(`${key}=`)).join('\n');
    rejectWithoutRewrite(file, content, key);
  });

  it.each(managedKeys)('refuse une valeur altérée : %s', (key) => {
    const file = fixture();
    const content = readFileSync(file, 'utf8').split('\n').map((line) => line.startsWith(`${key}=`) ? `${key}=wrong.example` : line).join('\n');
    rejectWithoutRewrite(file, content, key);
  });

  it.each(managedKeys.slice(0, 4))('compare les points littéralement : %s', (key) => {
    const file = fixture();
    const content = readFileSync(file, 'utf8').split('\n').map((line) => line.startsWith(`${key}=`) ? line.replace('10.0.0.7', '10x0x0x7') : line).join('\n');
    rejectWithoutRewrite(file, content, key);
  });

  it.each(managedKeys)('refuse une seconde définition contradictoire : %s', (key) => {
    const file = fixture();
    rejectWithoutRewrite(file, `${readFileSync(file, 'utf8')}\n${key}=wrong.example\n`, key);
  });

  it.each(['TEMPO_DEFAULT_SNI=10.0.0.7', ' TEMPO_DEFAULT_SNI = wrong.example', 'export TEMPO_DEFAULT_SNI=wrong.example', 'TEMPO_DEFAULT_SNI: wrong.example'])('refuse aussi la définition en double %s', (duplicate) => {
    const file = fixture();
    rejectWithoutRewrite(file, `${readFileSync(file, 'utf8')}\n${duplicate}\n`, 'TEMPO_DEFAULT_SNI');
  });

  it('refuse un gabarit non résolu dans le contenu réellement conservé', () => {
    const file = fixture();
    // Clé opérateur supplémentaire : le contrôle des seules clés gérées ne
    // suffit pas à détecter ce jeton restant dans le fichier existant.
    rejectWithoutRewrite(file, `${readFileSync(file, 'utf8')}\nTEMPO_NONPROD_HASH=__UNRESOLVED_HASH__\n`, 'jetons non résolus');
  });
});
