import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Operator harness for an EXISTING owned disposable instance. The lifecycle
// parent creates/removes the instance. This file never installs a new stack,
// creates an unrelated service, publishes a port or removes a volume.
//
// RUN_LINUX_UPDATE_TESTS=1 TEMPO_UPDATE_TEST_STATE=/.../instance_test \
// TEMPO_UPDATE_TEST_PACKAGE=/.../second-extracted-package/tempo \
// pnpm exec vitest run tests/integration/linux-update-rollback.test.ts
//
// The candidate must have a distinct real source SHA, identical infrastructure
// and the same 72 migration checksums. It is a synthetic test release supplied
// by the parent, never a published product release. It is built by the real
// update command, then the real rollback returns to the original exact image.
//
// Provenance: this scenario has really been executed — by ROOT, on an owned
// Linux host (LINUX-CYCLE19-state.json, LINUX-CYCLE19-UPDATE-ROLLBACK-PROOF.json:
// update then rollback, control backups and restores passed, 72 migrations and
// checksums per database, zero published ports, equal persistence, exact return
// image). It has never been executed by the agent, which ran no Docker and no
// SSH. The three roles stay dev runtimes on *_test databases: nothing here
// simulates or exercises the prod or staging runtime modes.
const ENABLED = process.env.RUN_LINUX_UPDATE_TESTS === '1';
const ENVS = ['prod', 'dev', 'staging'] as const;
const SERVICES = ['postgres', 'tempo-prod', 'tempo-dev', 'tempo-staging', 'proxy'] as const;
const VOLUMES = ['pgdata', 'uploads_prod', 'uploads_dev', 'uploads_staging', 'caddy_data', 'caddy_config'] as const;
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
type Release = { sourceSha: string; image: string; imageId: string; version: string; postgresImage: string; caddyImage: string };
type State = { profile: string; status: string; instanceId: string; project: string; network: string; volumePrefix: string; lanBind: string; release: Release };
type Container = { id: string; image: string; running: boolean; health: string | null; labels: Record<string, string>; ports: Record<string, unknown[] | null> | null; mappedPorts: Record<string, unknown[] | null> | null; networkMode: string };

function command(label: string, executable: string, args: string[], input?: string) {
  const result = spawnSync(executable, args, { encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024, env: process.env });
  // Never attach captured stdout/stderr to an assertion: SQL and operations
  // may hold credentials in memory. Root can inspect dedicated private receipts.
  if (result.status !== 0 || result.error) throw new Error(`${label} failed (exit ${result.status ?? 'none'}, signal ${result.signal ?? 'none'}); consult the instance receipts.`);
  return result.stdout;
}
function jsonFile<T>(file: string): T { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; }
function requireGuard(condition: boolean, message: string): asserts condition { if (!condition) throw new Error(message); }
function envFile(file: string) {
  const entries: Record<string, string> = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const split = line.indexOf('=');
    requireGuard(split > 0, 'Invalid fixture environment file.');
    entries[line.slice(0, split)] = line.slice(split + 1);
  }
  return entries;
}
function treeFingerprint(root: string) {
  const digest = createHash('sha256');
  function visit(relative: string) {
    for (const name of fs.readdirSync(path.join(root, relative)).sort()) {
      const child = path.join(relative, name), full = path.join(root, child), stat = fs.lstatSync(full);
      requireGuard(!stat.isSymbolicLink(), 'Fixture configuration links are refused.');
      if (stat.isDirectory()) visit(child);
      else {
        requireGuard(stat.isFile(), 'Fixture configuration special files are refused.');
        digest.update(child).update(String(stat.mode & 0o777)).update(fs.readFileSync(full));
      }
    }
  }
  visit('');
  return digest.digest('hex');
}
function migrationSources(pack: string) {
  const directory = path.join(pack, 'prisma/migrations');
  const result: Record<string, string> = {};
  for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) result[entry.name] = sha256(fs.readFileSync(path.join(directory, entry.name, 'migration.sql')));
  }
  return result;
}

// ── Inspection des conteneurs : JSON réel, puis projection ───────────────────
// Le cycle 18 s'est arrêté ici, avant toute mutation (LINUX-CYCLE18-INSPECT-
// DIAGNOSIS.json) : « docker inspect --format » rendait
// « template parsing error at <.State.Health>: map has no entry for key Health »
// sur le proxy. Un service sans HEALTHCHECK n'a tout simplement pas la clé ;
// le template Go échoue au parsing, AVANT d'évaluer la condition. Ce n'était
// donc pas un service malade, et « {{if .State.Health}} » ne peut pas exprimer
// cette absence. Le JSON complet, lui, se parse.
// On lit donc le document réel et on n'en projette que les champs utiles :
// Config.Env contient les variables du conteneur, il ne doit jamais remonter
// dans une erreur ni dans une assertion.
type InspectDocument = {
  Id?: unknown;
  Image?: unknown;
  State?: { Running?: unknown; Health?: { Status?: unknown } | null } | null;
  Config?: { Labels?: unknown } | null;
  HostConfig?: { PortBindings?: unknown; NetworkMode?: unknown } | null;
  NetworkSettings?: { Ports?: unknown } | null;
};

function requiredText(value: unknown, field: string): string {
  requireGuard(typeof value === 'string' && value.length > 0, `Container inspection is missing ${field}.`);
  return value;
}

function portMap(value: unknown, field: string): Record<string, unknown[] | null> | null {
  if (value === null || value === undefined) return null;
  requireGuard(typeof value === 'object' && !Array.isArray(value), `Container inspection ${field} is malformed.`);
  const map: Record<string, unknown[] | null> = {};
  for (const [key, bindings] of Object.entries(value as Record<string, unknown>)) {
    requireGuard(bindings === null || Array.isArray(bindings), `Container inspection ${field} is malformed.`);
    map[key] = (bindings as unknown[] | null) ?? null;
  }
  return map;
}

/**
 * Projection testable de `docker inspect`. Une absence de Health reste `null`
 * et se distingue donc d'un statut dégradé : l'appelant décide, par service,
 * si cette absence est licite (proxy) ou refusée (applications et postgres).
 * Aucun document brut, aucune variable d'environnement n'est rendu, même en
 * échec.
 */
function projectContainer(raw: string): Container {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Container inspection returned unreadable JSON.');
  }
  const documents = Array.isArray(parsed) ? parsed : [parsed];
  requireGuard(documents.length === 1, 'Container inspection must describe exactly one container.');
  const entry = documents[0] as InspectDocument | null;
  requireGuard(entry !== null && typeof entry === 'object', 'Container inspection is malformed.');
  const state: NonNullable<InspectDocument['State']> = entry.State ?? {};
  requireGuard(typeof state === 'object', 'Container inspection State is malformed.');
  const rawHealth = state.Health;
  // Une forme inattendue n'est pas une absence : refuser ici évite qu'un Health
  // mal lu soit pris pour « pas de HEALTHCHECK » et ne laisse passer le proxy.
  requireGuard(rawHealth === undefined || rawHealth === null || (typeof rawHealth === 'object' && !Array.isArray(rawHealth)), 'Container inspection health status is malformed.');
  const health = (rawHealth as { Status?: unknown } | null | undefined)?.Status;
  requireGuard(health === undefined || health === null || typeof health === 'string', 'Container inspection health status is malformed.');
  const rawLabels = entry.Config?.Labels;
  requireGuard(rawLabels === undefined || rawLabels === null || (typeof rawLabels === 'object' && !Array.isArray(rawLabels)), 'Container inspection labels are malformed.');
  const labels: Record<string, string> = {};
  for (const [key, value] of Object.entries((rawLabels ?? {}) as Record<string, unknown>)) {
    requireGuard(typeof value === 'string', 'Container inspection labels are malformed.');
    labels[key] = value;
  }
  return {
    id: requiredText(entry.Id, 'Id'),
    image: requiredText(entry.Image, 'Image'),
    running: state.Running === true,
    health: typeof health === 'string' ? health : null,
    labels,
    ports: portMap(entry.HostConfig?.PortBindings, 'PortBindings'),
    mappedPorts: portMap(entry.NetworkSettings?.Ports, 'NetworkSettings.Ports'),
    networkMode: requiredText(entry.HostConfig?.NetworkMode, 'NetworkMode'),
  };
}

// No filesystem reads, random generation, processes or Docker calls occur
// before this explicitly enabled scenario.
describe.skipIf(!ENABLED)('Linux package — real update and code rollback on an owned existing instance', () => {
  it('serves both exact releases and preserves accounts, sessions, secrets, uploads and 72 migrations', () => {
    requireGuard(process.platform === 'linux', 'This operational test requires an authorized Linux host.');
    const suppliedState = process.env.TEMPO_UPDATE_TEST_STATE ?? '';
    const suppliedPackage = process.env.TEMPO_UPDATE_TEST_PACKAGE ?? '';
    requireGuard(path.isAbsolute(suppliedState) && suppliedState.endsWith('_test'), 'An absolute existing *_test state directory is required.');
    requireGuard(path.isAbsolute(suppliedPackage), 'An absolute extracted candidate package directory is required.');
    const stateDir = fs.realpathSync(suppliedState), candidate = fs.realpathSync(suppliedPackage);
    requireGuard(stateDir === path.resolve(suppliedState) && stateDir.endsWith('_test'), 'A symlinked disposable state directory is refused.');
    const stateFile = path.join(stateDir, 'instance.json');
    const state = () => jsonFile<State>(stateFile);
    const original = state();
    requireGuard(original.profile === 'disposable-test' && original.status === 'pret' && original.lanBind === '127.0.0.1', 'Only a ready loopback disposable instance is accepted.');
    requireGuard(/^[a-z0-9]{16,64}$/.test(original.instanceId), 'Invalid disposable instance identity.');
    requireGuard(fs.readFileSync(path.join(stateDir, '.disposable-test'), 'utf8').trim() === original.instanceId, 'Disposable ownership marker mismatch.');
    const currentPack = () => {
      const current = state();
      const expected = path.join(stateDir, 'releases', current.release.sourceSha, 'pack');
      const actual = fs.realpathSync(path.join(stateDir, 'current-package'));
      requireGuard(actual === expected, 'Current package does not resolve to the retained release.');
      return actual;
    };
    const oldPack = currentPack();
    const releaseTool = path.join(oldPack, 'deploy/linux/bin/tempo-release.mjs');
    command('instance validation', process.execPath, [path.join(oldPack, 'deploy/linux/bin/tempo-state.mjs'), 'validate', stateFile]);
    command('current package integrity', process.execPath, [releaseTool, 'verify', oldPack]);
    command('candidate package integrity', process.execPath, [releaseTool, 'verify', candidate]);
    command('infrastructure compatibility', process.execPath, [releaseTool, 'compatible', oldPack, candidate]);
    const candidateManifest = jsonFile<{ sourceSha: string }>(path.join(candidate, 'MANIFEST.json'));
    requireGuard(/^[a-f0-9]{40}$/.test(candidateManifest.sourceSha) && candidateManifest.sourceSha !== original.release.sourceSha, 'Candidate must identify a distinct real commit.');
    const sourceMigrations = migrationSources(oldPack);
    expect(Object.keys(sourceMigrations)).toHaveLength(72);
    expect(migrationSources(candidate)).toEqual(sourceMigrations);
    requireGuard(!fs.existsSync(path.join(stateDir, '.release-operation.lock')) && !fs.existsSync(path.join(stateDir, '.backup-restore.lock')), 'An operation already owns this instance.');

    function compose(args: string[], input?: string) {
      return command('owned Docker Compose operation', 'docker', ['compose', '--project-directory', stateDir,
        '--env-file', path.join(stateDir, 'compose.env'), '-f', path.join(currentPack(), 'deploy/linux/compose/docker-compose.disposable.yml'), ...args], input);
    }
    function inspect(service: string): Container {
      const id = compose(['ps', '-aq', service]).trim();
      requireGuard(/^[a-f0-9]{12,64}$/.test(id), 'An owned service is absent or ambiguous.');
      // JSON réel puis projection : le template Go échouait au parsing sur une
      // clé Health absente, ce qui est le cas normal du proxy.
      return projectContainer(command('owned container inspection', 'docker', ['inspect', id]));
    }
    function assertBoundary() {
      const current = state();
      requireGuard(current.instanceId === original.instanceId && current.profile === 'disposable-test', 'Instance identity changed.');
      const discovered = compose(['ps', '-a', '--services']).trim().split(/\s+/).filter(Boolean).sort();
      expect(discovered).toEqual([...SERVICES].sort());
      const pg = inspect('postgres');
      for (const service of SERVICES) {
        const container = service === 'postgres' ? pg : inspect(service);
        expect(container.labels['com.docker.compose.project']).toBe(original.project);
        expect(container.labels['com.docker.compose.service']).toBe(service);
        expect(container.running).toBe(true);
        if (service !== 'proxy') expect(container.health).toBe('healthy');
        expect(Object.values(container.ports ?? {}).flat().filter(Boolean)).toHaveLength(0);
        expect(Object.values(container.mappedPorts ?? {}).flat().filter(Boolean)).toHaveLength(0);
        if (service !== 'postgres') expect(container.networkMode).toBe(`container:${pg.id}`);
        if (service.startsWith('tempo-')) expect(container.image).toBe(current.release.imageId);
      }
      const network = JSON.parse(command('owned network inspection', 'docker', ['network', 'inspect', original.network]))[0];
      expect(network.Labels['com.docker.compose.project']).toBe(original.project);
      expect(network.Internal).toBe(true);
      for (const suffix of VOLUMES) {
        const volume = JSON.parse(command('owned volume inspection', 'docker', ['volume', 'inspect', `${original.volumePrefix}_${suffix}`]))[0];
        expect(volume.Labels['com.docker.compose.project']).toBe(original.project);
        expect(volume.Labels['com.docker.compose.volume']).toBe(`tempo_${suffix}`);
      }
      for (const env of ENVS) {
        const values = envFile(path.join(stateDir, 'secrets', `env.${env}`));
        let url: URL;
        try { url = new URL(values.DATABASE_URL); } catch { throw new Error('Invalid loopback fixture database URL.'); }
        requireGuard(url.hostname === '127.0.0.1' && url.pathname === `/tempo_${env}_test`, 'Database guard refused a non-owned target.');
        requireGuard(values.TEMPO_ENV === 'dev' && values.TEMPO_RESET_ENABLED === '0' && values.TEMPO_DISABLED_JOBS === '*', 'Runtime test guards are missing.');
      }
    }
    function sql(environment: typeof ENVS[number], query: string) {
      return compose(['exec', '-T', 'postgres', 'psql', '-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-U', 'tempo_operator', '-d', `tempo_${environment}_test`, '-f', '-'], query);
    }
    function verifyMigrations() {
      for (const env of ENVS) {
        const rows = JSON.parse(sql(env, 'SELECT json_agg(json_build_object(\'name\',migration_name,\'checksum\',checksum,\'finished\',finished_at IS NOT NULL,\'rolledBack\',rolled_back_at IS NOT NULL) ORDER BY migration_name) FROM public."_prisma_migrations";')) as Array<{ name: string; checksum: string; finished: boolean; rolledBack: boolean }>;
        expect(rows).toHaveLength(72);
        for (const row of rows) {
          expect(row.finished && !row.rolledBack).toBe(true);
          expect(row.checksum).toBe(sourceMigrations[row.name]);
        }
        expect(new Set(rows.map((row) => row.name)).size).toBe(72);
      }
    }
    function persistence() {
      const accounts = createHash('sha256'), uploads: Record<string, string> = {};
      for (const env of ENVS) {
        const count = Number(sql(env, 'SELECT count(*) FROM public."User";').trim());
        requireGuard(Number.isInteger(count) && count > 0, 'The existing fixture must already have real initialized accounts.');
        const query = 'SELECT row_to_json(t) FROM (SELECT id,name,slug FROM "Organization" ORDER BY id) t; SELECT row_to_json(t) FROM (SELECT id,"organizationId",email,"passwordHash","identitySubjectId","identitySource","isSuperAdmin",role,status,"mustChangePassword" FROM "User" ORDER BY id) t; SELECT row_to_json(t) FROM (SELECT * FROM "Session" ORDER BY id) t; SELECT row_to_json(t) FROM (SELECT * FROM "IdentitySubject" ORDER BY id) t;';
        accounts.update(env).update(sql(env, query));
        // In-container hashing reads existing fixture files; no marker or data
        // is created, so the parent's own persistence baseline remains intact.
        const program = `const fs=require('node:fs'),p=require('node:path'),c=require('node:crypto'),h=c.createHash('sha256');let count=0;function walk(r=''){for(const n of fs.readdirSync(p.join('/app/uploads',r)).sort()){const q=p.join(r,n),f=p.join('/app/uploads',q),s=fs.lstatSync(f);if(s.isSymbolicLink())throw Error('link');if(s.isDirectory())walk(q);else{if(!s.isFile())throw Error('special');h.update(q).update(String(s.mode&511)).update(fs.readFileSync(f));count++;}}}walk();process.stdout.write(JSON.stringify({count,digest:h.digest('hex')}));`;
        const proof = JSON.parse(compose(['exec', '-T', `tempo-${env}`, 'node', '-e', program])) as { count: number; digest: string };
        requireGuard(proof.count > 0, 'The lifecycle parent must create an upload proof in each volume before this test.');
        uploads[env] = proof.digest;
      }
      return { accounts: accounts.digest('hex'), secrets: treeFingerprint(path.join(stateDir, 'secrets')),
        caddy: treeFingerprint(path.join(stateDir, 'caddy')), uploads };
    }
    function operation(pack: string, name: string, args: string[]) {
      return command(name, 'bash', [path.join(pack, 'deploy/linux/bin', name), '--state-dir', stateDir, ...args]);
    }
    function receipts(kind: string) {
      const result: string[] = [];
      for (const entry of fs.readdirSync(path.join(stateDir, 'receipts'), { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith(kind + '-')) {
          const file = path.join(stateDir, 'receipts', entry.name, 'receipt.json');
          if (fs.existsSync(file)) result.push(file);
        }
      }
      return result;
    }

    assertBoundary();
    verifyMigrations();
    const initialPersistence = persistence();
    const previousUpdates = new Set(receipts('update'));
    const previousRollbacks = new Set(receipts('rollback'));
    const proofFile = path.join(stateDir, 'receipts', `update-rollback-test-${randomBytes(8).toString('hex')}.json`);
    let phase = 'update';
    try {
      operation(oldPack, 'tempo-update.sh', ['--package', candidate]);
      expect(state().status).toBe('pret');
      expect(state().release.sourceSha).toBe(candidateManifest.sourceSha);
      expect(state().release.imageId).toMatch(/^sha256:[a-f0-9]{64}$/);
      assertBoundary();
      verifyMigrations();
      expect(persistence()).toEqual(initialPersistence);
      const updates = receipts('update').filter((file) => !previousUpdates.has(file));
      expect(updates).toHaveLength(1);
      const update = jsonFile<{ phase: string; schemaChanged: boolean; restoreVerified: boolean; previousRelease: Release; nextRelease: Release }>(updates[0]);
      expect(update.phase).toBe('passed');
      expect(update.schemaChanged).toBe(false);
      expect(update.restoreVerified).toBe(true);
      expect(update.previousRelease.imageId).toBe(original.release.imageId);
      expect(update.nextRelease.imageId).toBe(state().release.imageId);
      const updatedImageId = state().release.imageId;
      phase = 'rollback';
      operation(currentPack(), 'tempo-rollback.sh', ['--receipt', updates[0]]);
      expect(state().status).toBe('pret');
      expect(state().release).toEqual(original.release);
      expect(currentPack()).toBe(oldPack);
      assertBoundary();
      verifyMigrations();
      expect(persistence()).toEqual(initialPersistence);
      operation(oldPack, 'tempo-health.sh', []);
      const rollbacks = receipts('rollback').filter((file) => !previousRollbacks.has(file));
      expect(rollbacks).toHaveLength(1);
      const rollback = jsonFile<{ phase: string; restoreVerified: boolean }>(rollbacks[0]);
      expect(rollback.phase).toBe('passed');
      expect(rollback.restoreVerified).toBe(true);
      requireGuard(!fs.existsSync(path.join(stateDir, '.release-operation.lock')) && !fs.existsSync(path.join(stateDir, '.backup-restore.lock')), 'An operation lock remained after success.');
      fs.writeFileSync(proofFile, JSON.stringify({ status: 'passed', instanceId: original.instanceId,
        originalSourceSha: original.release.sourceSha, candidateSourceSha: candidateManifest.sourceSha,
        originalImageId: original.release.imageId, candidateImageId: updatedImageId, returnedImageId: state().release.imageId,
        migrationCountPerDatabase: 72, publishedHostPorts: 0, persistence: initialPersistence,
        updateReceipt: updates[0], rollbackReceipt: rollbacks[0], checkedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
    } catch (error) {
      fs.writeFileSync(proofFile, JSON.stringify({ status: 'failed', phase, instanceId: original.instanceId,
        originalSourceSha: original.release.sourceSha, candidateSourceSha: candidateManifest.sourceSha,
        currentSourceSha: state().release.sourceSha, checkedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
      throw error;
    }
  }, 3_600_000);
});

// La projection se joue sans Docker : c'est la preuve équivalente de la cause
// exacte du cycle 18, un document sans State.Health devant se lire et non
// échouer. Ces cas tournent donc aussi hors opt-in.
describe('projection de l’inspection Docker', () => {
  const SECRET = 'super-secret-value-never-echoed';

  function document(health: { Status: string } | null, running = true): string {
    const state: Record<string, unknown> = { Running: running };
    if (health) state.Health = health;
    return JSON.stringify([{
      Id: 'a'.repeat(64),
      Image: `sha256:${'b'.repeat(64)}`,
      State: state,
      Config: {
        Labels: { 'com.docker.compose.project': 'tempo_test', 'com.docker.compose.service': 'proxy' },
        // Jamais rendu : ni dans une assertion, ni dans une erreur.
        Env: [`DATABASE_URL=postgresql://operator:${SECRET}@127.0.0.1:5432/tempo_prod_test`],
      },
      HostConfig: { PortBindings: {}, NetworkMode: `container:${'c'.repeat(64)}` },
      NetworkSettings: { Ports: {} },
    }]);
  }

  it('lit un proxy sans Health : null, mais bien en cours d’exécution', () => {
    const container = projectContainer(document(null));
    expect(container.health).toBe(null);
    expect(container.running).toBe(true);
    expect(container.id).toBe('a'.repeat(64));
    expect(container.image).toBe(`sha256:${'b'.repeat(64)}`);
    expect(container.networkMode).toBe(`container:${'c'.repeat(64)}`);
    expect(container.labels['com.docker.compose.project']).toBe('tempo_test');
    expect(container.ports).toEqual({});
    expect(container.mappedPorts).toEqual({});
    // Le document porte un secret : la projection ne doit jamais le traverser.
    expect(JSON.stringify(container)).not.toContain(SECRET);
  });

  it('conserve healthy et unhealthy, sans les confondre avec une absence', () => {
    expect(projectContainer(document({ Status: 'healthy' })).health).toBe('healthy');
    expect(projectContainer(document({ Status: 'unhealthy' })).health).toBe('unhealthy');
    expect(projectContainer(document({ Status: 'starting' })).health).toBe('starting');
    // Un absent et un unhealthy ne se ressemblent pas : une application sans
    // HEALTHCHECK est détectée, son assertion « healthy » échoue.
    expect(projectContainer(document(null)).health).not.toBe(projectContainer(document({ Status: 'unhealthy' })).health);
    expect(projectContainer(document(null)).health === 'healthy').toBe(false);
  });

  it('signale un arrêt plutôt que de le masquer', () => {
    expect(projectContainer(document({ Status: 'healthy' }, false)).running).toBe(false);
  });

  it('refuse un document illisible sans rendre son contenu', () => {
    const unreadable = `{"State": ${document(null)}`;
    let message = '';
    try {
      projectContainer(unreadable);
    } catch (error) {
      message = String((error as Error).message);
    }
    expect(message).not.toBe('');
    expect(message).not.toContain(SECRET);
    expect(message.length).toBeLessThan(200);
  });

  it('refuse un champ indispensable absent plutôt que de projeter un faux conteneur', () => {
    const withoutId = document(null).replace(/"Id":"[a-f0-9]+",/, '');
    expect(() => projectContainer(withoutId)).toThrow(/Id/);
    expect(() => projectContainer(document(null).replace(/"NetworkMode":"[^"]*"/, '"NetworkMode":null'))).toThrow(/NetworkMode/);
    expect(() => projectContainer('[]')).toThrow(/exactly one container/);
    expect(() => projectContainer(document({ Status: 'healthy' }).replace('"Health":{"Status":"healthy"}', '"Health":"healthy"'))).toThrow(/health status/);
  });
});
