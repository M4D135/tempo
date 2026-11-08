import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const PACK = path.resolve(__dirname, '../../deploy/linux');
const source = readFileSync(path.join(PACK, 'bin/tempo-identity-check.sh'), 'utf8');
const start = source.indexOf('assert_public_closure() {');
const end = source.indexOf('\ncase "$PHASE" in', start);
if (start < 0 || end < start) throw new Error('Fonction de sonde publique introuvable.');
const probe = source.slice(start, end);
const directories: string[] = [];
const privateMarker = 'private-test-marker-do-not-log';

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function runProbe(exitCode: number, httpStatus: string) {
  const directory = mkdtempSync(path.join(tmpdir(), 'tempo-public-probe-diagnostic-'));
  directories.push(directory);
  return spawnSync('bash', ['-c', `
    source "$REVIEW_PACK/lib/common.sh"
    compose() {
      case "$*" in
        'ps -q proxy') printf 'owned-proxy';;
        'exec -T tempo-dev curl --config /tmp/tempo-public-probe.conf -o /dev/null')
          printf '%s' "$MOCK_HTTP_STATUS"
          printf '%s' "$MOCK_PRIVATE_MARKER" >&2
          return "$MOCK_CURL_EXIT";;
        *) return 99;;
      esac
    }
    docker() { printf running; }
    instance_proxy_ip() { printf 127.0.0.1; }
    copy_into_container() { test -f "$1"; }
    remove_from_container() { :; }
    read_dev="$MOCK_PRIVATE_MARKER"
    probe_dir="$REVIEW_DIRECTORY"
    PROBE_ID=diagnostic-probe
    TEMPO_LAN_HOST=tempo.test
    COPIED_IN_CONTAINER=()
    ${probe}
    assert_public_closure
  `], {
    encoding: 'utf8',
    env: {
      ...process.env,
      REVIEW_PACK: PACK,
      REVIEW_DIRECTORY: directory,
      MOCK_CURL_EXIT: String(exitCode),
      MOCK_HTTP_STATUS: httpStatus,
      MOCK_PRIVATE_MARKER: privateMarker,
    },
  });
}

describe('diagnostic de la vraie sonde publique sans transport Docker', () => {
  it.each([[28, '000'], [35, '000'], [26, ''], [7, '000'], [1, '404']] as const)('refuse curl %s et conserve seulement le statut HTTP valide', (exitCode, status) => {
    const result = runProbe(exitCode, status);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`code sonde ${exitCode}`);
    expect(result.stderr).toContain(`statut HTTP ${status || 'indisponible'}`);
    expect(result.stdout + result.stderr).not.toContain(privateMarker);
    expect(result.stdout).not.toContain('prouvée fermée');
  });

  it('ne publie pas une sortie non HTTP du transport en erreur', () => {
    const result = runProbe(26, privateMarker);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('code sonde 26, statut HTTP indisponible');
    expect(result.stdout + result.stderr).not.toContain(privateMarker);
  });

  it('accepte seulement la preuve curl réussi et HTTP 404', () => {
    const result = runProbe(0, '404');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Route interne prouvée fermée');
    expect(result.stdout + result.stderr).not.toContain(privateMarker);
  });

  it('refuse une route publiée même si le transport réussit', () => {
    const result = runProbe(0, '200');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('statut 200');
    expect(result.stdout + result.stderr).not.toContain(privateMarker);
  });

  it('refuse une sortie non HTTP même si le transport réussit, sans la publier', () => {
    const result = runProbe(0, privateMarker);
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).not.toContain(privateMarker);
  });
});
