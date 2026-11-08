import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const jobs = [
  'accrual',
  'closeout',
  'offboarding-sweep',
  'projection',
  'reminders',
  'retention',
];

describe('exploitation VPS prête pour une release atomique', () => {
  it('épingle les jobs métier sur la release active et borne leurs relances', () => {
    for (const job of jobs) {
      const service = read(`deploy/vps/tempo-${job}.service`);
      const runner = read(`deploy/vps/${job}.sh`);

      expect(service).toContain(`ExecStart=%h/apps/tempo/current/deploy/vps/${job}.sh`);
      expect(service).toContain('Requires=tempo-postgres.service');
      expect(service).toContain('StartLimitBurst=3');
      expect(service).toContain('TimeoutStartSec=30min');
      expect(runner).toContain('assert-active-source.sh');
      expect(runner).toContain('pnpm exec tsx');
      expect(runner).not.toMatch(/\bnpx\b/);
    }

    const guard = read('deploy/vps/assert-active-source.sh');
    expect(guard).toContain("rev-parse --verify 'HEAD^{commit}'");
    expect(guard).toContain('status --porcelain=v1');
    expect(guard).toContain('release_commit');
  });

  it('garde la clé Server Actions et exécute les intégrations sur une base jetable', () => {
    const install = read('deploy/vps/install.sh');

    expect(install).toContain('server-actions-encryption.key');
    expect(install).toContain('NEXT_SERVER_ACTIONS_ENCRYPTION_KEY="$action_key" pnpm build');
    expect(install).toContain('action_key_bytes');
    expect(install).toContain('gate_db="tempo_gate_');
    // Le sandbox d'identité n'accepte qu'un nom de base strictement [a-z0-9_] :
    // le séparateur « T » d'un horodatage ISO faisait refuser les suites
    // d'identité dès leur chargement sur le VPS. La convention est épinglée.
    expect(install).toContain('gate_db="tempo_gate_$(date +%Y%m%d%H%M%S)_$$_test"');
    expect(install).toContain('^tempo_gate_[0-9]{14}_[0-9]+_test$');
    expect(install).toContain('[[ "$gate_db" =~ ^[a-z0-9_]+$ ]]');
    expect(install).not.toMatch(/gate_db="tempo_gate_\$\(date \+%Y%m%dT/);
    // Le contrat est celui du sandbox d'identité (tests/helpers/identity-sandbox.ts,
    // /^[a-z0-9_]+$/ sur le nom de la base source). On extrait le format réellement
    // employé par l'installateur : aucun séparateur alphabétique n'est autorisé,
    // sinon les suites d'identité meurent au chargement sur le VPS.
    const gateFormat = /gate_db="tempo_gate_\$\(date (\+%[A-Za-z%]+)\)_\$\$_test"/.exec(install)?.[1];
    expect(gateFormat).toBe('+%Y%m%d%H%M%S');
    expect(`tempo_gate_20261023210716_12345_test`).toMatch(/^[a-z0-9_]+$/);
    expect(`tempo_gate_20261023T210716_12345_test`).not.toMatch(/^[a-z0-9_]+$/);
    const testCommand = install.replace(/[ \t]*\\\n\s*/g, ' ');
    expect(testCommand).toContain(
      'TEMPO_ENV=dev DATABASE_URL="$gate_url" TEMPO_RESET_TEST_OPERATOR_URL="$reset_test_operator_url" TEMPO_RESET_TEST_PGBIN="$PGBIN" pnpm test',
    );
    expect(install).toContain('unset reset_test_operator_url');
    expect(install).not.toMatch(/set_env_key[^\n]*TEMPO_RESET_TEST_OPERATOR_URL/);
    expect(install).toContain('DROP DATABASE IF EXISTS \\"$gate_db\\" WITH (FORCE)');
    expect(install).not.toContain('DATABASE_URL="$dev_url" pnpm test');
  });

  it('génère une fois un secret fort dédié aux décisions email', () => {
    const install = read('deploy/vps/install.sh');

    expect(install).toContain('mail-action-secret.key');
    expect(install).toContain('openssl rand -base64 32');
    expect(install).toContain('mail_action_secret_bytes');
    expect(install).toContain('set_env_key "$SHARED/env.prod" MAIL_ACTION_SECRET');
    expect(install).toContain('set_env_key "$SHARED/env.dev" MAIL_ACTION_SECRET');
    expect(install).toContain('set_env_key "$SHARED/env.staging" MAIL_ACTION_SECRET');
    // Constat S7 : clé de chiffrement au repos du secret SSO, même cycle de vie.
    expect(install).toContain('sso-secret.key');
    for (const environment of ['prod', 'dev', 'staging']) expect(install).toContain(`set_env_key "$SHARED/env.${environment}" SSO_SECRET_KEY`);
    expect(install).toContain('TEMPO_ENV=prod MAIL_ACTION_SECRET="$mail_action_secret"');
    expect(install).not.toContain('tempo-dev-insecure-action-secret');
  });

  it('valide une sauvegarde restaurée avant migration et ne purge qu’après TLS', () => {
    const install = read('deploy/vps/install.sh');
    const backup = install.indexOf('bash deploy/vps/backup.sh');
    const restore = install.indexOf('bash deploy/vps/restore-test.sh');
    const prodMigration = install.indexOf('DATABASE_URL="$prod_url" pnpm exec prisma migrate deploy');
    const tlsValidated = install.indexOf('# Release, trois services et terminaison TLS');
    const rotation = install.indexOf('# Rotation après validation seulement');

    expect(backup).toBeGreaterThan(-1);
    expect(restore).toBeGreaterThan(backup);
    expect(prodMigration).toBeGreaterThan(restore);
    expect(rotation).toBeGreaterThan(tlsValidated);
    expect(install).toContain('caddy_rollback_dir');
    // Constat X2 : seules les unités déjà redémarrées le sont de nouveau.
    expect(install).toContain('systemctl --user restart "${restarted_units[@]}"');
  });

  it('ne recharge Caddy que pour une configuration réellement modifiée', () => {
    const applyVhosts = read('deploy/vps/apply-vhosts.sh');

    expect(applyVhosts).toContain('caddy fmt --overwrite "$work_dir/Caddyfile"');
    expect(applyVhosts).toContain('generated_caddyfile = sys.argv[2]');
    expect(applyVhosts).toContain('stable_caddyfile = sys.argv[3]');
    expect(applyVhosts).toContain('normalize_generated_hide(config)');
    expect(applyVhosts).toContain(
      'stable_caddyfile if item == generated_caddyfile else item',
    );
    expect(applyVhosts).toContain('raise SystemExit(0 if live == desired else 1)');
  });

  it('ne réécrit pas les calendriers, ACL ou comptes administrés pendant une release', () => {
    const install = read('deploy/vps/install.sh');
    expect(install).not.toContain('pnpm school-holidays:sync');
    expect(install).not.toContain('scripts/migrate-acl.ts');
    expect(install).not.toContain('scripts/normalize-platform-admin.ts');
    expect(install).not.toContain('scripts/bootstrap-prod.ts');
    expect(install).toContain('tempo_provision_initial_production');
  });

  it('publie depuis le Mac sans secret GitHub persistant sur le VPS', () => {
    const publish = read('scripts/deploy-from-mac.sh');

    expect(publish).toContain('git push --porcelain origin main');
    expect(publish).toContain('git ls-remote origin refs/heads/main');
    expect(publish).toContain('git merge-base --is-ancestor');
    expect(publish).toContain('git bundle create');
    expect(publish).toContain('sha256sum -c -');
    expect(publish).toContain('git -C "$repo" merge --ff-only');
    expect(publish).toContain("bash '$REMOTE_REPO/deploy/vps/install.sh'");
  });

  it('restaure un dump frais dans une base unique et contrôle son contenu', () => {
    const restore = read('deploy/vps/restore-test.sh');

    expect(restore).toContain('MAX_DUMP_AGE_SECONDS');
    expect(restore).toContain('tempo_restore_$(date +%Y%m%dT%H%M%S)_$$_test');
    expect(restore).toContain('CREATE DATABASE \\"$TESTDB\\" OWNER tempo_prod');
    expect(restore).toContain('DROP DATABASE \\"$TESTDB\\"');
    expect(restore).toContain('--exit-on-error --no-owner --no-privileges');
    expect(restore).toContain('trap cleanup EXIT');
    expect(restore).toContain('SELECT count(*) FROM "Organization"');
  });

  it('programme sauvegarde et restauration en heure civile de Paris', () => {
    expect(read('deploy/vps/tempo-backup.service')).toContain(
      'ExecStart=%h/apps/tempo/current/deploy/vps/backup.sh',
    );
    expect(read('deploy/vps/tempo-backup.timer')).toContain('Europe/Paris');
    expect(read('deploy/vps/tempo-restore-test.timer')).toContain('Europe/Paris');
    expect(read('deploy/vps/tempo-closeout.timer')).toContain('Europe/Paris');
    expect(read('deploy/vps/tempo-offboarding-sweep.timer')).toContain('Europe/Paris');
  });

  it('redémarre toujours le service si une restauration uploads est interrompue après son arrêt', () => {
    const restoreUploads = read('deploy/vps/restore-uploads.sh');
    const rollbackStart = restoreUploads.indexOf('rollback_restore()');
    const serviceRestart = restoreUploads.indexOf(
      'if [ "$service_touched" -eq 1 ]; then',
      rollbackStart,
    );
    const previousGuard = restoreUploads.indexOf('if [ -d "$PREVIOUS" ]; then', rollbackStart);
    const previousGuardEnd = restoreUploads.indexOf(
      'if [ -d "$STAGE" ]',
      previousGuard,
    );
    const armed = restoreUploads.indexOf('service_touched=1');
    const stopped = restoreUploads.indexOf('systemctl --user stop "$SERVICE"', armed);

    expect(serviceRestart).toBeGreaterThan(previousGuardEnd);
    expect(armed).toBeGreaterThan(rollbackStart);
    expect(stopped).toBeGreaterThan(armed);
  });
});

// Constat X3 : un minuteur plus fréquent que l'heure ne doit pas se heurter à
// la limite de démarrage de son unité (le quatrième départ était refusé).
describe('minuteurs fréquents et limite de démarrage systemd', () => {
  const minutes = (value: string) => { const match = /^(\d+)\s*(min|s|h)?$/.exec(value.trim()); if (!match) return NaN; return Number(match[1]) * (match[2] === 'h' ? 60 : match[2] === 's' ? 1 / 60 : 1); };
  const timers = readdirSync(resolve(root, 'deploy/vps')).filter((name) => name.startsWith('tempo-') && name.endsWith('.timer'));
  it.each(timers)('%s : aucune limite inférieure au nombre de départs de la fenêtre', (timer) => {
    const schedule = /^OnCalendar=\*:0\/(\d+)$/m.exec(read(`deploy/vps/${timer}`));
    if (!schedule) return; // horaire ou plus rare : la borne de relance reste légitime
    const period = Number(schedule[1]);
    const service = read(`deploy/vps/${timer.replace(/\.timer$/, '.service')}`);
    const interval = /^StartLimitIntervalSec=(.+)$/m.exec(service)?.[1];
    const burst = /^StartLimitBurst=(\d+)$/m.exec(service)?.[1];
    if (interval === undefined && burst === undefined) return;
    expect(Number(burst)).toBeGreaterThanOrEqual(Math.ceil(minutes(interval ?? '10s') / period) + 1);
  });
  it('couvre bien l’outbox et les rappels de pointage, toutes les cinq minutes', () => {
    expect(timers).toEqual(expect.arrayContaining(['tempo-email-outbox.timer', 'tempo-attendance-reminders.timer']));
    for (const name of ['tempo-email-outbox', 'tempo-attendance-reminders']) expect(read(`deploy/vps/${name}.timer`)).toMatch(/^OnCalendar=\*:0\/5$/m);
  });
});

// Constat X8 : un avis haut ou critique sur une dépendance de production
// arrête le déploiement, sauf dérogation tracée.
describe('audit des dépendances dans la porte de déploiement', () => {
  it('lance pnpm audit --prod --audit-level high avant la porte qualité, avec une dérogation tracée', () => {
    const install = read('deploy/vps/install.sh');
    const audit = install.indexOf('pnpm audit --prod --audit-level high');
    expect(audit).toBeGreaterThan(0);
    expect(audit).toBeLessThan(install.indexOf('pnpm typecheck'));
    expect(install).toContain('if [ "${TEMPO_SKIP_AUDIT:-0}" = "1" ]; then');
    expect(install).toContain("printf 'audit=skipped %s\\n'");
  });
  it('déclare les versions minimales de Node et de pnpm', () => {
    expect(JSON.parse(read('package.json')).engines).toEqual({ node: '>=22', pnpm: '>=10' });
  });
});
