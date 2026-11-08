// Constat X1 : les tâches planifiées tournent pendant un déploiement et après
// un déploiement raté. Les scripts de deploy/vps ne s'exécutent pas hors du VPS :
// ils sont exécutés ici, réels, avec un faux HOME, un vrai dépôt Git et des
// substituts de pnpm et flock.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = process.cwd();
const script = (name: string) => resolve(repoRoot, 'deploy/vps', name);

describe('checkout dédié aux tâches planifiées', () => {
  let home = ''; let app = ''; let bin = ''; let log = '';
  const commits: string[] = [];
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const env = (lock: 'free' | 'held') => ({ ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, FAKE_LOCK: lock, DATABASE_URL: 'postgresql://synthetique' });
  const runJob = (lock: 'free' | 'held' = 'free') => spawnSync('bash', [script('accrual.sh')], { env: env(lock), encoding: 'utf8' });
  const sync = () => spawnSync('bash', [script('sync-jobs-checkout.sh')], { env: env('free'), encoding: 'utf8' });
  const release = (commit: string) => {
    const dir = join(app, 'releases', commit.slice(0, 8));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'source-commit'), `${commit}\n`);
    rmSync(join(app, 'current'), { force: true });
    symlinkSync(dir, join(app, 'current'));
  };
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'tempo-jobs-'));
    app = join(home, 'apps/tempo'); bin = join(home, 'bin'); log = join(home, 'pnpm.log');
    mkdirSync(join(app, 'shared'), { recursive: true }); mkdirSync(bin);
    writeFileSync(join(app, 'shared/env.prod'), 'TEMPO_ENV=prod\n');
    writeFileSync(join(bin, 'pnpm'), `#!/usr/bin/env bash\necho "$(basename "$PWD") $*" >>"${log}"\n`);
    writeFileSync(join(bin, 'flock'), '#!/usr/bin/env bash\n[ "$FAKE_LOCK" = free ]\n');
    chmodSync(join(bin, 'pnpm'), 0o755); chmodSync(join(bin, 'flock'), 0o755);
    const work = join(app, 'repo-work');
    mkdirSync(work, { recursive: true });
    git(work, 'init', '-q'); git(work, 'config', 'user.email', 'test@example.invalid'); git(work, 'config', 'user.name', 'Test');
    for (const version of ['A', 'B']) {
      writeFileSync(join(work, 'version.txt'), version);
      git(work, 'add', '.'); git(work, 'commit', '-qm', version);
      commits.push(git(work, 'rev-parse', 'HEAD'));
    }
    git(work, 'checkout', '-q', commits[0]);
    release(commits[0]);
  });
  afterAll(() => { if (home) rmSync(home, { recursive: true, force: true }); });

  it('premier passage : crée le checkout des tâches sur la release active', () => {
    const result = sync();
    expect(result.status).toBe(0);
    expect(git(join(app, 'repo-jobs'), 'rev-parse', 'HEAD')).toBe(commits[0]);
    expect(calls()).toContain('repo-jobs install --frozen-lockfile --prefer-offline');
  });

  it('pendant la porte (repo-work avancé), la tâche tourne sur la release active', () => {
    git(join(app, 'repo-work'), 'checkout', '-q', commits[1]);
    const result = runJob();
    expect(result.status).toBe(0);
    expect(calls().at(-1)).toBe('repo-jobs exec tsx scripts/run-accrual.ts');
  });

  it('entre la bascule de current et l’alignement : reportée sans échec si le déploiement tient le verrou', () => {
    release(commits[1]);
    const before = calls().length;
    const held = runJob('held');
    expect(held.status).toBe(0);
    expect(held.stderr).toContain('Job reporté : déploiement en cours');
    const free = runJob('free');
    expect(free.status).toBe(1);
    expect(free.stderr).toContain('Job refusé : le checkout des tâches ne correspond pas à la release active.');
    expect(calls().length).toBe(before);
  });

  it('après alignement, la tâche suit la nouvelle release', () => {
    expect(sync().status).toBe(0);
    expect(git(join(app, 'repo-jobs'), 'rev-parse', 'HEAD')).toBe(commits[1]);
    expect(runJob().status).toBe(0);
  });

  it('déploiement raté puis retour arrière : un alignement refusé laisse le checkout intact', () => {
    writeFileSync(join(app, 'repo-jobs/version.txt'), 'modifié à la main');
    release(commits[0]);
    const result = sync();
    expect(result.status).toBe(1);
    expect(git(join(app, 'repo-jobs'), 'rev-parse', 'HEAD')).toBe(commits[1]);
    git(join(app, 'repo-jobs'), 'checkout', '--', 'version.txt');
    expect(sync().status).toBe(0);
    expect(git(join(app, 'repo-jobs'), 'rev-parse', 'HEAD')).toBe(commits[0]);
    expect(runJob().status).toBe(0);
  });
});
