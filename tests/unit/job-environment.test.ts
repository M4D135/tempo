// Constat X6 : les tâches reçoivent env.prod par l'unité systemd
// (EnvironmentFile=, sans expansion) ; aucun wrapper ne le relit en shell. Un
// secret avec $, &, une espace ou des chevrons arrive tel quel.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const jobs = ['accrual', 'attendance-reminders', 'offboarding-sweep', 'email-outbox', 'reminders', 'closeout', 'retention', 'projection'];

describe('environnement des tâches planifiées', () => {
  let home = ''; let bin = '';
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'tempo-env-'));
    const app = join(home, 'apps/tempo'); bin = join(home, 'bin');
    mkdirSync(join(app, 'shared'), { recursive: true }); mkdirSync(bin);
    // Contenu hostile pour un `source` : il ne doit plus jamais être interprété.
    writeFileSync(join(app, 'shared/env.prod'), 'SMTP_PASS=Xy$7kQz\nMAIL_FROM=Tempo <a@b>\n');
    writeFileSync(join(bin, 'pnpm'), '#!/usr/bin/env bash\nprintf "%s" "$SMTP_PASS" >"$HOME/smtp-pass.txt"\n');
    writeFileSync(join(bin, 'flock'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(bin, 'pnpm'), 0o755); chmodSync(join(bin, 'flock'), 0o755);
    const jobsDir = join(app, 'repo-jobs');
    mkdirSync(jobsDir, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: jobsDir, encoding: 'utf8' }).trim();
    git('init', '-q'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
    writeFileSync(join(jobsDir, 'version.txt'), 'A'); git('add', '.'); git('commit', '-qm', 'A');
    const release = join(app, 'releases/a');
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, 'source-commit'), `${git('rev-parse', 'HEAD')}\n`);
    symlinkSync(release, join(app, 'current'));
  });
  afterAll(() => { if (home) rmSync(home, { recursive: true, force: true }); });

  it.each(jobs)('%s reçoit le secret littéral et son unité porte EnvironmentFile', (job) => {
    const secret = 'a$b&c d <x>;y';
    const result = spawnSync('bash', [resolve('deploy/vps', `${job}.sh`)], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, DATABASE_URL: 'postgresql://synthetique', SMTP_PASS: secret }, encoding: 'utf8' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(readFileSync(join(home, 'smtp-pass.txt'), 'utf8')).toBe(secret);
    expect(readFileSync(resolve('deploy/vps', `tempo-${job}.service`), 'utf8')).toContain('EnvironmentFile=%h/apps/tempo/shared/env.prod');
  });

  it('refuse de tourner sans environnement plutôt que de relire env.prod', () => {
    const result = spawnSync('bash', [resolve('deploy/vps/accrual.sh')], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, DATABASE_URL: '' }, encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('systemctl --user start tempo-accrual.service');
  });
});
