import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repository = process.cwd();
const helper = path.join(repository, 'deploy/linux/bin/tempo-release.mjs');
const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
let workspace: string;
let fixture: string;
let commit: string;
let extracted: string;
let archive: string;
const temporary: string[] = [];
function write(root: string, relative: string, text: string) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function git(...args: string[]) {
  return execFileSync('git', ['-C', fixture, ...args], { encoding: 'utf8', env: {
    ...process.env, GIT_AUTHOR_DATE: '2026-01-02T03:04:05Z', GIT_COMMITTER_DATE: '2026-01-02T03:04:05Z',
  } }).trim();
}
function run(command: string, ...args: string[]) {
  return spawnSync(process.execPath, [helper, command, ...args], { encoding: 'utf8' });
}
function copyPackage() {
  const destination = fs.mkdtempSync(path.join(workspace, 'copy-'));
  fs.cpSync(extracted, destination, { recursive: true });
  temporary.push(destination);
  return destination;
}
function build(source = commit, out = path.join(workspace, 'out')) {
  return spawnSync('bash', [path.join(fixture, 'scripts/build-linux-package.sh'), source], {
    env: { ...process.env, OUT_DIR: out }, encoding: 'utf8',
  });
}
const baseSql = 'CREATE TABLE "Thing" ("id" TEXT PRIMARY KEY);\n';
function migrationFixture(sql?: string) {
  const root = fs.mkdtempSync(path.join(workspace, 'migration-'));
  write(root, 'prisma/migrations/20260101_base/migration.sql', baseSql);
  if (sql) write(root, 'prisma/migrations/20260102_new/migration.sql', sql);
  const row = { name: '20260101_base', checksum: hash(baseSql), finished: true, rolledBack: false };
  const inventory = { prod: [row], dev: [row], staging: [row] };
  write(root, 'snapshot.json', JSON.stringify(inventory));
  return { root, inventory, snapshot: path.join(root, 'snapshot.json') };
}

beforeAll(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'tempo-release-unit-'));
  fixture = path.join(workspace, 'repository');
  fs.mkdirSync(fixture);
  for (const relative of ['scripts/build-linux-package.sh', 'scripts/check-migrations.mjs', 'install-tempo.sh', 'deploy/linux/bin/tempo-release.mjs', 'deploy/linux/images.lock']) {
    write(fixture, relative, fs.readFileSync(path.join(repository, relative), 'utf8'));
  }
  for (const name of ['install-tempo.sh', 'tempo-state.mjs', 'tempo-update.sh', 'tempo-rollback.sh', 'tempo-backup.sh', 'tempo-restore.sh']) {
    write(fixture, 'deploy/linux/bin/' + name, '# synthetic fixture, never executed\n');
  }
  write(fixture, 'deploy/linux/Dockerfile', 'FROM scratch\n');
  write(fixture, 'deploy/linux/compose/docker-compose.yml', 'services: {}\n');
  write(fixture, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
  write(fixture, 'pnpm-workspace.yaml', 'packages: []\n');
  write(fixture, 'prisma/migrations/20260101_base/migration.sql', baseSql);
  write(fixture, '.env.committed', 'MUST_NOT_SHIP=example\n');
  write(fixture, 'secrets/test.txt', 'fixture-secret\n');
  write(fixture, 'node_modules/ignored.txt', 'fixture-cache\n');
  git('init', '--quiet');
  git('config', 'user.name', 'Release fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('add', '.');
  git('commit', '--quiet', '-m', 'Create isolated packaging fixture');
  commit = git('rev-parse', 'HEAD');
  const result = build();
  expect(result.status, result.stderr).toBe(0);
  archive = path.join(workspace, 'out', fs.readdirSync(path.join(workspace, 'out')).find((file) => file.endsWith('.tar.gz'))!);
  execFileSync('tar', ['-xzf', archive, '-C', workspace]);
  extracted = path.join(workspace, 'tempo');
}, 20_000);
afterAll(() => { if (workspace) fs.rmSync(workspace, { recursive: true, force: true }); });

describe('Linux release archive built from an exact Git source', () => {
  it('produces identical gzip bytes from the same commit, regardless of dirty files', () => {
    write(fixture, 'deploy/linux/images.lock', '[node]\nref=invalid-working-tree-value\n');
    write(fixture, 'untracked-secret.txt', 'not committed\n');
    const out = path.join(workspace, 'second-output');
    const result = build(commit, out);
    expect(result.status, result.stderr).toBe(0);
    const second = path.join(out, path.basename(archive));
    expect(hash(fs.readFileSync(second))).toBe(hash(fs.readFileSync(archive)));
    expect(fs.readFileSync(second + '.sha256', 'utf8')).toBe(hash(fs.readFileSync(second)) + '  ' + path.basename(second) + '\n');
  });
  it('verifies a complete inventory and preserves source-specific pinned images', () => {
    const result = run('verify', extracted);
    expect(result.status, result.stderr).toBe(0);
    const manifest = JSON.parse(result.stdout);
    expect(manifest.sourceSha).toBe(commit);
    expect(manifest.sourceCommit).toBe(commit);
    expect(manifest.installEntry).toBe('install-tempo.sh');
    expect(manifest.images.node).toContain('@sha256:');
    expect(fs.statSync(path.join(extracted, 'install-tempo.sh')).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(path.join(extracted, 'install-tempo.sh'), 'utf8')).toContain('--pack-root "$ROOT" "$@"');
    for (const name of ['.env.committed', 'secrets', 'node_modules', '.git', 'untracked-secret.txt']) expect(fs.existsSync(path.join(extracted, name))).toBe(false);
  });
  it('refuses an unknown source and never replaces an existing archive with different bytes', () => {
    expect(build('0'.repeat(40)).status).not.toBe(0);
    const out = path.join(workspace, 'corrupt-output');
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, path.basename(archive)), 'previous contents');
    expect(build(commit, out).status).not.toBe(0);
    expect(fs.readFileSync(path.join(out, path.basename(archive)), 'utf8')).toBe('previous contents');
  });
  it('rejects committed symlinks instead of following paths outside source', () => {
    git('checkout', '--', 'deploy/linux/images.lock');
    fs.symlinkSync('/etc/passwd', path.join(fixture, 'unsafe-link'));
    git('add', 'unsafe-link');
    git('commit', '--quiet', '-m', 'Add unsafe fixture link');
    expect(build(git('rev-parse', 'HEAD'), path.join(workspace, 'symlink-output')).status).not.toBe(0);
  });
});

describe('Package integrity before any deployment mutation', () => {
  it.each(['corrupt', 'missing', 'extra', 'traversal', 'symlink', 'duplicate'])('rejects %s content', (kind) => {
    const root = copyPackage();
    const sums = path.join(root, 'SHA256SUMS.txt');
    if (kind === 'corrupt') fs.appendFileSync(path.join(root, 'pnpm-lock.yaml'), 'tamper');
    if (kind === 'missing') fs.unlinkSync(path.join(root, 'pnpm-lock.yaml'));
    if (kind === 'extra') write(root, 'unlisted.txt', 'surprise');
    if (kind === 'traversal') fs.appendFileSync(sums, '0'.repeat(64) + '  ./../outside\n');
    if (kind === 'symlink') { fs.unlinkSync(path.join(root, 'pnpm-lock.yaml')); fs.symlinkSync('/etc/passwd', path.join(root, 'pnpm-lock.yaml')); }
    if (kind === 'duplicate') fs.appendFileSync(sums, fs.readFileSync(sums, 'utf8').split('\n')[0] + '\n');
    const result = run('verify', root);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Release refused');
  });
  it('retains verified bytes and changes current-package only to a verified release', () => {
    const state = fs.mkdtempSync(path.join(workspace, 'state-'));
    const retained = run('retain', extracted, state);
    expect(retained.status, retained.stderr).toBe(0);
    expect(run('select', state, commit).status).toBe(0);
    const link = path.join(state, 'current-package');
    const before = fs.readlinkSync(link);
    expect(run('select', state, '0'.repeat(40)).status).not.toBe(0);
    expect(fs.readlinkSync(link)).toBe(before);
    fs.appendFileSync(path.join(retained.stdout, 'pnpm-lock.yaml'), 'tamper');
    expect(run('retain', extracted, state).status).not.toBe(0);
  });
});

describe('Served migration inventories and code rollback', () => {
  it('checks all three databases independently and returns additive pending migrations', () => {
    const f = migrationFixture('ALTER TABLE "Thing" ADD COLUMN "description" TEXT;\n');
    const result = run('migrations', f.root, f.snapshot, 'update');
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ schemaChanged: true, environments: {
      prod: { applied: 1, pending: ['20260102_new'] }, dev: { applied: 1, pending: ['20260102_new'] }, staging: { applied: 1, pending: ['20260102_new'] },
    } });
    expect(run('migrations', f.root, f.snapshot, 'equal').status).not.toBe(0);
  });
  it.each(['checksum', 'unfinished', 'missing-db', 'missing-source'])('refuses %s in any served database', (kind) => {
    const f = migrationFixture();
    if (kind === 'checksum') f.inventory.staging[0] = { ...f.inventory.staging[0], checksum: '0'.repeat(64) };
    if (kind === 'unfinished') f.inventory.dev[0] = { ...f.inventory.dev[0], finished: false };
    if (kind === 'missing-db') f.inventory.dev = [];
    if (kind === 'missing-source') f.inventory.prod[0] = { ...f.inventory.prod[0], name: 'missing' };
    fs.writeFileSync(f.snapshot, JSON.stringify(f.inventory));
    expect(run('migrations', f.root, f.snapshot).status).not.toBe(0);
  });
  it.each([
    'DROP TABLE "Thing";',
    '-- tempo:migration-destructive approved elsewhere\nDROP TABLE "Thing";',
    'ALTER TABLE "Thing" ALTER COLUMN "id" TYPE INTEGER;',
    'DELETE FROM "Thing";',
    'DO $$ BEGIN RAISE NOTICE \'dynamic\'; END $$;',
  ])('refuses incompatible or unplanned migration %s', (sql) => {
    const f = migrationFixture(sql);
    expect(run('migrations', f.root, f.snapshot).status).not.toBe(0);
  });
  it('permits code rollback only for the exact completed release with no schema change', () => {
    const release = { sourceSha: 'b'.repeat(40), image: 'tempo:next', imageId: 'sha256:' + 'b'.repeat(64), postgresImage: 'pg', caddyImage: 'caddy' };
    const previous = { ...release, sourceSha: 'a'.repeat(40), imageId: 'sha256:' + 'a'.repeat(64) };
    const state = { instanceId: 'instance', release };
    const journal = { schemaVersion: 1, kind: 'update', phase: 'passed', instanceId: 'instance', nextRelease: release, previousRelease: previous, schemaChanged: false };
    const root = fs.mkdtempSync(path.join(workspace, 'rollback-'));
    write(root, 'state.json', JSON.stringify(state));
    const output = path.join(root, 'target.json');
    const attempt = (changes: object) => {
      write(root, 'receipt.json', JSON.stringify({ ...journal, ...changes }));
      return run('rollback-plan', path.join(root, 'receipt.json'), path.join(root, 'state.json'), output);
    };
    expect(attempt({}).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(output, 'utf8'))).toEqual(previous);
    for (const changes of [{ schemaChanged: true }, { phase: 'failed' }, { instanceId: 'other' }, { nextRelease: { ...release, imageId: 'sha256:' + 'c'.repeat(64) } }]) expect(attempt(changes).status).not.toBe(0);
  });
});

// ── Pré-vol d'intégrité de l'installateur, réellement exécuté ─────────────────
// L'installateur s'arrêtait à « Contrôle d'intégrité du pack » sur une archive
// pourtant valide : la dernière itération de sa boucle de garde se terminait sur
// une condition fausse, la fonction remontait le statut 1 et « set -e » tuait
// l'appelant avant même la création de l'état et des conteneurs
// (LINUX-CYCLE15-INTEGRITY-DIAGNOSIS.json). Ce bloc ne cherche donc pas de texte :
// il exécute le corps exact de la fonction dans un shell placé sous les mêmes
// options que l'installateur, contre l'archive authentique fabriquée plus haut.
describe('installer build-context preflight, executed under set -e', () => {
  const installerPath = path.join(repository, 'deploy/linux/bin/install-tempo.sh');
  const commonPath = path.join(repository, 'deploy/linux/lib/common.sh');

  function preflightBody(): string {
    const installer = fs.readFileSync(installerPath, 'utf8');
    const start = installer.indexOf('prepare_build_context() {');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = installer.indexOf('\n}\n', start);
    expect(end).toBeGreaterThan(start);
    const body = installer.slice(start, end + 3);
    // Le corps extrait est bien celui qui porte les interdictions et le vrai
    // vérificateur : une fonction vidée de son contenu rendrait ce bloc vert.
    expect(body).toContain('forbidden in .env node_modules .git');
    expect(body).toContain('tempo-release.mjs');
    expect(body).toContain('validate_sha');
    return body;
  }

  function runPreflight(packRoot: string) {
    const script = [
      `source '${commonPath}'`, // pose « set -Eeuo pipefail », comme l'installateur
      `HERE=${JSON.stringify(path.join(repository, 'deploy/linux/bin'))}`,
      `PACK_ROOT=${JSON.stringify(packRoot)}`,
      preflightBody(),
      'prepare_build_context',
      'printf "sha=%s\\nctx=%s\\nver=%s\\n" "$SOURCE_SHA" "$BUILD_CONTEXT" "$PACK_VERSION"',
    ].join('\n');
    return spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  }

  it('accepts an authentic verified archive and keeps its source SHA and context', () => {
    const packRoot = copyPackage();
    expect(run('verify', packRoot).status).toBe(0);

    const result = runPreflight(packRoot);
    // C'est exactement la régression de la passe 15 : statut 1 sur archive valide.
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`sha=${commit}\n`);
    expect(result.stdout).toContain(`ctx=${packRoot}\n`);
    expect(result.stdout).toMatch(/ver=\S+/);
    // Le contexte retenu est l'archive vérifiée, jamais un répertoire de travail.
    expect(fs.existsSync(path.join(result.stdout.match(/ctx=(.*)\n/)![1], 'MANIFEST.json'))).toBe(true);
  });

  it('still refuses a build context carrying forbidden directories', () => {
    for (const forbidden of ['.git', 'node_modules']) {
      const packRoot = copyPackage();
      // Répertoire VIDE : « verify » n'enumerate que des fichiers, il reste vert.
      // Le refus observé vient donc bien de la garde, pas du vérificateur.
      fs.mkdirSync(path.join(packRoot, forbidden));
      expect(run('verify', packRoot).status, `verify should still pass for ${forbidden}`).toBe(0);

      const result = runPreflight(packRoot);
      expect(result.status, `preflight should refuse ${forbidden}`).not.toBe(0);
      expect(result.stderr).toContain(forbidden);
    }
  });

  it('refuses a tampered archive and an unlisted secret file before any container', () => {
    const tampered = copyPackage();
    const dockerfile = path.join(tampered, 'deploy/linux/Dockerfile');
    fs.writeFileSync(dockerfile, fs.readFileSync(dockerfile, 'utf8') + '# tampered\n');
    expect(runPreflight(tampered).status).not.toBe(0);

    const polluted = copyPackage();
    fs.writeFileSync(path.join(polluted, '.env'), 'DATABASE_URL=postgresql://usager:mot-de-passe@hote/base\n');
    const result = runPreflight(polluted);
    expect(result.status).not.toBe(0);
    // Aucune valeur de secret ne remonte dans le diagnostic.
    expect(result.stderr + result.stdout).not.toContain('mot-de-passe');
  });
});
