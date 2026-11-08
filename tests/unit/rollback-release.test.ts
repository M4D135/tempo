// Constat X2 : le retour arrière d'install.sh, exécuté tel qu'écrit avec un
// systemctl substitué. Un échec DEV ne redémarre que DEV, jamais PROD, et les
// fichiers d'unité remplacés sont restaurés.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const install = readFileSync('deploy/vps/install.sh', 'utf8');
function slice(start: string, end: string, after = start) {
  const from = install.indexOf(start);
  const to = install.indexOf(end, install.indexOf(after, from));
  expect(from).toBeGreaterThanOrEqual(0); expect(to).toBeGreaterThan(from);
  return install.slice(from, to + end.length);
}
const functions = slice('restarted_units=()', '\n}\n', 'rollback_release() {');
const backupLoop = slice('for unit_name in tempo.service tempo-dev.service tempo-staging.service; do\n    if [ -f "$UNIT_DIR/$unit_name" ]; then', 'done\n');

describe('retour arrière de la bascule', () => {
  let root = '';
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  it('ne redémarre que les unités déjà redémarrées et restaure les fichiers d’unité', () => {
    root = mkdtempSync(join(tmpdir(), 'tempo-rollback-'));
    const units = join(root, 'units'); const app = join(root, 'app');
    mkdirSync(units); mkdirSync(join(app, 'releases/ancienne'), { recursive: true });
    writeFileSync(join(units, 'tempo.service'), 'ancienne prod\n');
    writeFileSync(join(units, 'tempo-dev.service'), 'ancien dev\n');
    const script = `set -Eeuo pipefail
LOG=${JSON.stringify(join(root, 'systemctl.log'))}
systemctl() { printf '%s\\n' "$*" >>"$LOG"; }
UNIT_DIR=${JSON.stringify(units)}; APP_ROOT=${JSON.stringify(app)}; previous_release=${JSON.stringify(join(app, 'releases/ancienne'))}
caddy_changed=0; caddy_rollback_dir=""; CADDY_SHARED=""
${functions}
${backupLoop}
for unit_name in tempo.service tempo-dev.service tempo-staging.service; do echo "nouvelle $unit_name" >"$UNIT_DIR/$unit_name"; done
restart_unit tempo-dev.service
rollback_release
`;
    const result = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(readFileSync(join(root, 'systemctl.log'), 'utf8').trim().split('\n')).toEqual(['--user restart tempo-dev.service', '--user daemon-reload', '--user restart tempo-dev.service']);
    expect(readFileSync(join(units, 'tempo.service'), 'utf8')).toBe('ancienne prod\n');
    expect(readFileSync(join(units, 'tempo-dev.service'), 'utf8')).toBe('ancien dev\n');
    expect(existsSync(join(units, 'tempo-staging.service'))).toBe(false);
  });

  it('migrations : garde additive dans la porte, rejeu sur la copie restaurée, réessai Caddy en PROD', () => {
    expect(install).toContain('node scripts/check-migrations.mjs --applied "$applied_migrations"');
    expect(install).toContain('bash deploy/vps/restore-test.sh --migrate');
    expect(install.indexOf('restore-test.sh --migrate')).toBeLessThan(install.indexOf('TEMPO_ENV=prod DATABASE_URL="$prod_url" pnpm exec prisma migrate deploy'));
    expect(readFileSync('deploy/vps/restore-test.sh', 'utf8')).toContain('pnpm exec prisma migrate deploy');
    expect(readFileSync('deploy/vps/tempo.estrasse.fr.Caddyfile', 'utf8')).toMatch(/reverse_proxy 127\.0\.0\.1:3400 \{\s*lb_try_duration 15s\s*lb_try_interval 250ms/);
  });
});
