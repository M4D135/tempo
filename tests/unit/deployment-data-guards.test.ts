import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { assertBusinessDatabaseEmpty, assertProductionInitialized, quoteTable } from '../../scripts/lib/deployment-data';

const helper = resolve('deploy/vps/deployment-data.sh');
function runDeployData(args: string[], rejectEmpty = false) {
  return spawnSync('bash', ['-c', `
set -euo pipefail
source "$1"
shift
pnpm() {
  printf 'pnpm %s\\n' "$*"
  if [ "$REJECT_EMPTY" = 1 ] && [ "$4" = --empty ]; then return 43; fi
}
systemctl() { printf 'systemctl %s\\n' "$*"; }
prod_url=synthetic
platform_admin_email=admin@example.invalid
SHARED=/synthetic
tempo_parse_install_args "$@"
tempo_check_production_state
tempo_provision_initial_production
tempo_enable_initial_business_jobs tempo-accrual.timer tempo-retention.timer
`, 'test', helper, ...args], { encoding: 'utf8', env: { ...process.env, REJECT_EMPTY: rejectEmpty ? '1' : '0', tempo_initialize_prod: '1' } });
}

describe('déploiement et données administrées', () => {
  it('exécute seulement une lecture de contrôle en mode mise à jour, même avec un ancien flag hérité', () => {
    const result = runDeployData([]);
    expect(result.status).toBe(0);
    expect(result.stdout.match(/^pnpm .*$/gm)).toEqual(['pnpm exec tsx scripts/check-production-state.ts --initialized']);
    expect(result.stdout).not.toContain('systemctl');
    expect(result.stdout).toContain('état existant préservé');
  });

  it('réserve le bootstrap à une option explicite sans activer les timers', () => {
    const result = runDeployData(['--initialize-prod']);
    expect(result.status).toBe(0);
    expect(result.stdout.match(/^pnpm .*$/gm)).toEqual([
      'pnpm exec tsx scripts/check-production-state.ts --empty',
      'pnpm exec tsx scripts/bootstrap-prod.ts --initialize-empty-production',
    ]);
    expect(result.stdout).not.toContain('systemctl');
    expect(result.stdout).not.toMatch(/migrate-acl|school-holidays|normalize-platform/);
  });

  it('s’arrête avant toute initialisation si la garde de base vide refuse', () => {
    const result = runDeployData(['--initialize-prod'], true);
    expect(result.status).toBe(43);
    expect(result.stdout).not.toContain('bootstrap-prod');
    expect(result.stdout).not.toContain('systemctl');
  });

  it.each([['--initialize'], ['--initialize-prod', '--initialize-prod'], ['--skip-data-guard']])('refuse les arguments ambigus %j avant toute commande', (...args) => {
    const result = runDeployData(args);
    expect(result.status).toBe(64);
    expect(result.stdout).toBe('');
  });

  it('conserve sauvegarde et restauration isolée avant migration, sans refresh de DEV ni seed servi', () => {
    const source = readFileSync(resolve('deploy/vps/install.sh'), 'utf8');
    const backup = source.indexOf('bash deploy/vps/backup.sh');
    const restore = source.indexOf('bash deploy/vps/restore-test.sh');
    const migration = source.indexOf('DATABASE_URL="$prod_url" pnpm exec prisma migrate deploy');
    expect(backup).toBeGreaterThan(-1);
    expect(restore).toBeGreaterThan(backup);
    expect(migration).toBeGreaterThan(restore);
    expect(source).not.toMatch(/bash .*refresh-dev-from-prod/);
    expect(source).not.toMatch(/DATABASE_URL="\$(?:prod|dev|staging)_url".*(?:seed|reset)/);
    expect(source).not.toMatch(/systemctl --user (?:disable|stop) tempo-(?:accrual|retention|closeout|reminders)/);
    expect(source).not.toMatch(/systemctl --user enable --now tempo-(?:accrual|retention|closeout|reminders)/);
  });

  it('vérifie encore une vraie restauration avant le contrôle de base vierge', () => {
    const source = readFileSync(resolve('deploy/vps/restore-test.sh'), 'utf8');
    const restored = source.indexOf('"$PGBIN/pg_restore" --exit-on-error --no-owner --no-privileges');
    const emptyGuard = source.indexOf('if [ "$restore_expect_empty" -eq 1 ]; then');
    expect(emptyGuard).toBeGreaterThan(restored);
    expect(source).toContain('"$SCRIPT_DIR/verify-restored-empty.sql"');
    expect(source).toContain('[ "$organizations" -gt 0 ]');
    const invalid = spawnSync('bash', ['deploy/vps/restore-test.sh', '--skip-checks'], { encoding: 'utf8' });
    expect(invalid.status).toBe(64);
    expect(invalid.stdout).toBe('');
  });
});

describe('garde sur toutes les données métier, y compris un provisionnement partiel', () => {
  function reader(tables: Record<string, boolean>) {
    const $queryRawUnsafe = vi.fn(async (sql: string) => {
      if (sql.includes('pg_tables')) return Object.keys(tables).map((name) => ({ name }));
      const table = Object.keys(tables).find((name) => sql.includes(quoteTable(name)));
      return [{ populated: table ? tables[table] : false }];
    });
    return { $queryRawUnsafe } as unknown as Parameters<typeof assertBusinessDatabaseEmpty>[0];
  }

  it('accepte une base vierge avec son historique de migration', async () => {
    await expect(assertBusinessDatabaseEmpty(reader({ Organization: false, User: false }))).resolves.toBeUndefined();
  });
  it('refuse une organisation existante sans révéler son identité', async () => {
    await expect(assertBusinessDatabaseEmpty(reader({ Organization: true }))).rejects.toThrow('la base contient déjà des données');
  });
  it('refuse aussi une ligne historique isolée sans organisation', async () => {
    await expect(assertBusinessDatabaseEmpty(reader({ Organization: false, TrialRequest: true }))).rejects.toThrow('la base contient déjà des données');
  });
  it('ne provisionne jamais implicitement une base vide en mode mise à jour', async () => {
    await expect(assertProductionInitialized(reader({ Organization: false }))).rejects.toThrow('--initialize-prod');
    await expect(assertProductionInitialized(reader({ Organization: true }))).resolves.toBeUndefined();
  });
});
