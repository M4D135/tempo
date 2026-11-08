import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  activeProjectNames,
  assertDisposableProjectDatabaseUrl,
  assertFreshProjectDatabase,
  assertProjectDatabaseRequest,
  E2E_PROJECT_NAMES,
  manifestOwnsTarget,
  postgresServerIdentity,
  projectDatabaseName,
  requestedProjects,
  resolveProjectTargets,
  type RunDatabaseManifest,
} from '../e2e/project-database';
import {
  claimFileName,
  claimProjectDatabase,
  manifestFileName,
  readOwnedManifests,
  removeRunManifest,
  writeRunManifest,
} from '../e2e/run-manifest';
import { newInvocationId, normalizeInvocationId, normalizeRunId } from '../e2e/run-identity';
import { DatabaseTargetError } from '@/server/domain/database-target';
import { createDisposableDatabase, dropDisposableDatabase } from '../e2e/disposable-database';

const BASE_DATABASE_URL = 'postgresql://tempo:tempo@127.0.0.1:54330/tempo_e2e_2210_4242_test';
const BASE_URL = 'http://127.0.0.1:3140';
const RUN_ID = 'a1b2c3d4';

it('refuse un nom SQL non jetable même si l’URL de référence est jetable', async () => {
  // Port fermé : une régression ne doit jamais atteindre une base réelle.
  const reference = 'postgresql://test:test@127.0.0.1:1/reference_test';
  await expect(createDisposableDatabase(reference, 'not_disposable'))
    .rejects.toThrow(/suffixé _test/);
  await expect(dropDisposableDatabase(reference, 'not_disposable'))
    .rejects.toThrow(/suffixé _test/);
});

function databaseNameOf(url: string): string {
  return new URL(url).pathname.slice(1);
}

describe('cibles E2E par projet (mode historique mono-serveur)', () => {
  it('laisse tous les projets sur la base et le serveur fournis par l’appelant', () => {
    const targets = resolveProjectTargets({
      databaseUrl: BASE_DATABASE_URL,
      baseUrl: BASE_URL,
      crossBrowser: false,
      runId: RUN_ID,
    });
    expect(targets).toHaveLength(E2E_PROJECT_NAMES.length);
    for (const target of targets) {
      expect(target.databaseUrl).toBe(BASE_DATABASE_URL);
      expect(target.baseUrl).toBe(BASE_URL);
      expect(target.port).toBe(3140);
    }
  });
});

describe('cibles E2E par projet (mode multi-navigateurs)', () => {
  const targets = resolveProjectTargets({
    databaseUrl: BASE_DATABASE_URL,
    baseUrl: BASE_URL,
    crossBrowser: true,
    runId: RUN_ID,
  });

  it('donne à chaque projet sa propre base jetable et son propre port', () => {
    const databaseNames = targets.map((target) => databaseNameOf(target.databaseUrl));
    const ports = targets.map((target) => target.port);
    expect(new Set(databaseNames).size).toBe(E2E_PROJECT_NAMES.length);
    expect(new Set(ports).size).toBe(E2E_PROJECT_NAMES.length);
    expect(ports).toEqual([3140, 3141, 3142, 3143, 3144]);
    for (const [index, target] of targets.entries()) {
      expect(databaseNames[index]).toBe(
        `tempo_e2e_2210_4242_${RUN_ID}_${target.projectName}_test`,
      );
      expect(databaseNames[index]).toMatch(/_test$/);
      expect(target.baseUrl).toBe(`http://127.0.0.1:${3140 + index}`);
      // Le serveur du projet et les clients pg du projet visent la même base.
      expect(new URL(target.databaseUrl).port).toBe('54330');
      expect(target.databaseUrl).toContain('tempo:tempo@127.0.0.1:54330/');
    }
  });

  it('n’utilise jamais la base de référence comme base de projet', () => {
    for (const target of targets) {
      expect(target.databaseUrl).not.toBe(BASE_DATABASE_URL);
    }
  });

  it('isole deux runs concurrents même avec la même base de référence', () => {
    const other = resolveProjectTargets({
      databaseUrl: BASE_DATABASE_URL,
      baseUrl: BASE_URL,
      crossBrowser: true,
      runId: 'ffee0011',
    });
    const first = new Set(targets.map((target) => databaseNameOf(target.databaseUrl)));
    for (const target of other) {
      expect(first.has(databaseNameOf(target.databaseUrl))).toBe(false);
    }
  });

  it('ne dérive qu’une base par projet créé et refuse de la réutiliser ailleurs', () => {
    const desktop = projectDatabaseName('tempo_e2e_2210_4242_test', 'desktop', RUN_ID);
    const firefox = projectDatabaseName('tempo_e2e_2210_4242_test', 'firefox', RUN_ID);
    expect(desktop).not.toBe(firefox);
    expect(() => projectDatabaseName('tempo_e2e_2210_4242_test', 'desktop', 'ABC'))
      .toThrow(/Identifiant de run/);
    expect(() => projectDatabaseName('tempo_e2e_2210_4242_test', 'opera', RUN_ID))
      .toThrow(/Projet E2E inconnu/);
  });

  it('refuse un nom de base dérivé au-delà de 63 octets', () => {
    const longStem = `tempo_e2e_${'x'.repeat(60)}`;
    expect(() => resolveProjectTargets({
      databaseUrl: `postgresql://tempo:tempo@127.0.0.1:54330/${longStem}_test`,
      baseUrl: BASE_URL,
      crossBrowser: true,
      runId: RUN_ID,
    })).toThrow(DatabaseTargetError);
    expect(() => projectDatabaseName(`${longStem}_test`, 'webkit-mobile', RUN_ID))
      .toThrow(/63 octets/);
  });

  it('refuse une base de référence sans suffixe _test en mode multi-navigateurs', () => {
    expect(() => resolveProjectTargets({
      databaseUrl: 'postgresql://tempo:tempo@127.0.0.1:54330/tempo',
      baseUrl: BASE_URL,
      crossBrowser: true,
      runId: RUN_ID,
    })).toThrow(/_test/);
  });

  it('refuse une cible servie, distante ou sans identifiant de run', () => {
    expect(() => resolveProjectTargets({
      databaseUrl: 'postgresql://tempo:tempo@db.example.com:5432/remote_test',
      baseUrl: BASE_URL,
      crossBrowser: true,
      runId: RUN_ID,
    })).toThrow(DatabaseTargetError);
    expect(() => resolveProjectTargets({
      databaseUrl: 'postgresql://tempo:tempo@127.0.0.1:54330/tempo_prod',
      baseUrl: BASE_URL,
      crossBrowser: true,
      runId: RUN_ID,
    })).toThrow(DatabaseTargetError);
    expect(() => resolveProjectTargets({
      databaseUrl: 'postgresql://tempo:tempo@127.0.0.1:54330/tempo_staging',
      baseUrl: BASE_URL,
      crossBrowser: true,
      runId: RUN_ID,
    })).toThrow(DatabaseTargetError);
    expect(() => resolveProjectTargets({
      databaseUrl: BASE_DATABASE_URL,
      baseUrl: BASE_URL,
      crossBrowser: true,
    })).toThrow(/Identifiant de run/);
  });

  it('refuse un E2E_BASE_URL non loopback, hors racine, sans port ou trop haut', () => {
    expect(() => resolveProjectTargets({
      databaseUrl: BASE_DATABASE_URL,
      baseUrl: 'http://192.168.1.5:3140',
      crossBrowser: true,
      runId: RUN_ID,
    })).toThrow(/loopback/);
    expect(() => resolveProjectTargets({
      databaseUrl: BASE_DATABASE_URL,
      baseUrl: 'http://127.0.0.1:3140/app',
      crossBrowser: true,
      runId: RUN_ID,
    })).toThrow(/racine/);
    expect(() => resolveProjectTargets({
      databaseUrl: BASE_DATABASE_URL,
      baseUrl: 'http://127.0.0.1',
      crossBrowser: true,
      runId: RUN_ID,
    })).toThrow(/port explicite/);
    expect(() => resolveProjectTargets({
      databaseUrl: BASE_DATABASE_URL,
      baseUrl: 'http://127.0.0.1:65534',
      crossBrowser: true,
      runId: RUN_ID,
    })).toThrow(/65535/);
  });
});

describe('garde des bases jetables créées par la préparation', () => {
  it('accepte une base *_test loopback et rejette tout le reste', () => {
    expect(() => assertDisposableProjectDatabaseUrl(
      'postgresql://tempo:tempo@127.0.0.1:54330/tempo_e2e_1_desktop_test',
    )).not.toThrow();
    expect(() => assertDisposableProjectDatabaseUrl(
      'postgresql://tempo:tempo@db.example.com:5432/ok_test',
    )).toThrow(/loopback/);
    expect(() => assertDisposableProjectDatabaseUrl(
      'postgresql://tempo:tempo@127.0.0.1:54330/tempo_dev',
    )).toThrow(/_test/);
    expect(() => assertDisposableProjectDatabaseUrl(
      `postgresql://tempo:tempo@127.0.0.1:54330/${'y'.repeat(64)}_test`,
    )).toThrow(/63 octets/);
  });

  it('n’accepte pour un serveur que la base canonique de son projet', () => {
    const desktop = `postgresql://tempo:tempo@127.0.0.1:54330/tempo_e2e_2210_4242_${RUN_ID}_desktop_test`;
    expect(assertProjectDatabaseRequest({
      baseDatabaseUrl: BASE_DATABASE_URL,
      databaseUrl: desktop,
      runId: RUN_ID,
      projectName: 'desktop',
    })).toEqual({ databaseName: `tempo_e2e_2210_4242_${RUN_ID}_desktop_test`, projectName: 'desktop' });

    const firefox = desktop.replace('_desktop_test', '_firefox_test');
    expect(() => assertProjectDatabaseRequest({
      baseDatabaseUrl: BASE_DATABASE_URL,
      databaseUrl: firefox,
      runId: RUN_ID,
      projectName: 'desktop',
    })).toThrow(/inattendue/);
    expect(() => assertProjectDatabaseRequest({
      baseDatabaseUrl: BASE_DATABASE_URL,
      databaseUrl: desktop.replace('127.0.0.1:54330', '127.0.0.1:54329'),
      runId: RUN_ID,
      projectName: 'desktop',
    })).toThrow(/même PostgreSQL/);
    expect(() => assertProjectDatabaseRequest({
      baseDatabaseUrl: BASE_DATABASE_URL,
      databaseUrl: 'postgresql://tempo:tempo@127.0.0.1:54330/tempo_dev',
      runId: RUN_ID,
      projectName: 'desktop',
    })).toThrow(/_test/);
  });
});

describe('refus de réutiliser une base existante', () => {
  it('n’autorise que la création d’une base absente', () => {
    expect(() => assertFreshProjectDatabase('tempo_e2e_run_desktop_test', false)).not.toThrow();
    expect(() => assertFreshProjectDatabase('tempo_e2e_run_desktop_test', true))
      .toThrow(/existe déjà/);
  });
});

const SERVER = postgresServerIdentity(BASE_DATABASE_URL);
const TARGETS = resolveProjectTargets({
  databaseUrl: BASE_DATABASE_URL,
  baseUrl: BASE_URL,
  crossBrowser: true,
  runId: RUN_ID,
});

function targetName(projectName: (typeof E2E_PROJECT_NAMES)[number]): string {
  return databaseNameOf(TARGETS.find((target) => target.projectName === projectName)!.databaseUrl);
}

function manifestFor(
  projectName: (typeof E2E_PROJECT_NAMES)[number],
  invocationId: string,
): RunDatabaseManifest {
  return {
    version: 2,
    invocationId,
    runId: RUN_ID,
    projectName,
    databaseName: targetName(projectName),
    server: SERVER,
  };
}

describe('identité non secrète du serveur PostgreSQL', () => {
  it('ne retient ni mot de passe ni URL brute', () => {
    expect(SERVER).toEqual({ host: '127.0.0.1', port: '54330', user: 'tempo' });
    expect(JSON.stringify(SERVER)).not.toContain('tempo:tempo');
  });

  it('autorise uniquement la même cible de serveur', () => {
    expect(postgresServerIdentity('postgresql://tempo@[::1]:54330/x_test'))
      .toEqual({ host: '::1', port: '54330', user: 'tempo' });
    expect(postgresServerIdentity('postgresql://tempo@127.0.0.1/x_test').port).toBe('5432');
  });
});

describe('preuve de propriété (pure)', () => {
  const invocationId = newInvocationId();

  it('exige invocation, runId, serveur et cible canonique', () => {
    expect(manifestOwnsTarget({
      invocationId, runId: RUN_ID, server: SERVER,
      manifest: manifestFor('desktop', invocationId), targets: TARGETS,
    })).toBe(true);
    expect(manifestOwnsTarget({
      invocationId, runId: RUN_ID, server: SERVER,
      manifest: manifestFor('desktop', newInvocationId()), targets: TARGETS,
    })).toBe(false);
    expect(manifestOwnsTarget({
      invocationId, runId: RUN_ID, server: SERVER,
      manifest: { ...manifestFor('desktop', invocationId), runId: 'ffee0011' }, targets: TARGETS,
    })).toBe(false);
    expect(manifestOwnsTarget({
      invocationId, runId: RUN_ID, server: SERVER,
      manifest: { ...manifestFor('desktop', invocationId), server: { ...SERVER, port: '5432' } },
      targets: TARGETS,
    })).toBe(false);
    expect(manifestOwnsTarget({
      invocationId, runId: RUN_ID, server: SERVER,
      manifest: { ...manifestFor('desktop', invocationId), databaseName: 'tempo_prod' },
      targets: TARGETS,
    })).toBe(false);
  });
});

describe('manifestes réels sur un dossier temporaire', () => {
  let directory: string;
  const invocationId = newInvocationId();

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'tempo-e2e-manifests-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('ne supprime rien sans revendication ni manifeste (échec partiel)', async () => {
    // Manifeste sans revendication : la création n'a pas été prouvée.
    await writeRunManifest(manifestFor('desktop', invocationId), directory);
    expect(await readOwnedManifests({
      invocationId, runId: RUN_ID, targets: TARGETS, server: SERVER, directory,
    })).toEqual([]);
    // Revendication sans manifeste : interruption avant CREATE.
    await rm(join(directory, manifestFileName(invocationId, 'desktop')));
    await claimProjectDatabase({ invocationId, projectName: 'desktop', server: SERVER }, directory);
    expect(await readOwnedManifests({
      invocationId, runId: RUN_ID, targets: TARGETS, server: SERVER, directory,
    })).toEqual([]);
  });

  it('possède seulement les projets créés par cette invocation', async () => {
    await claimProjectDatabase({ invocationId, projectName: 'desktop', server: SERVER }, directory);
    await writeRunManifest(manifestFor('desktop', invocationId), directory);
    await claimProjectDatabase({ invocationId, projectName: 'firefox', server: SERVER }, directory);
    await writeRunManifest(manifestFor('firefox', invocationId), directory);
    await claimProjectDatabase({ invocationId, projectName: 'webkit', server: SERVER }, directory);

    const owned = await readOwnedManifests({
      invocationId, runId: RUN_ID, targets: TARGETS, server: SERVER, directory,
    });
    expect(owned.map((manifest) => manifest.projectName).sort()).toEqual(['desktop', 'firefox']);
  });

  it('refuse un manifeste stellaire d’une autre invocation, même avec le même runId', async () => {
    const staleInvocation = newInvocationId();
    await claimProjectDatabase({ invocationId: staleInvocation, projectName: 'desktop', server: SERVER }, directory);
    await writeRunManifest(manifestFor('desktop', staleInvocation), directory);

    expect(await readOwnedManifests({
      invocationId, runId: RUN_ID, targets: TARGETS, server: SERVER, directory,
    })).toEqual([]);
  });

  it('refuse de réutiliser une revendication déjà présente (invocation rejouée)', async () => {
    await claimProjectDatabase({ invocationId, projectName: 'desktop', server: SERVER }, directory);
    await expect(claimProjectDatabase(
      { invocationId, projectName: 'desktop', server: SERVER },
      directory,
    )).rejects.toThrow(/Preuve de propriété déjà présente/);
    expect(await readdir(directory)).toEqual([claimFileName(invocationId, 'desktop')]);
  });

  it('ignore une preuve portant un autre serveur PostgreSQL', async () => {
    const otherServer = { ...SERVER, port: '5432' };
    await claimProjectDatabase({ invocationId, projectName: 'desktop', server: otherServer }, directory);
    await writeRunManifest(manifestFor('desktop', invocationId), directory);
    expect(await readOwnedManifests({
      invocationId, runId: RUN_ID, targets: TARGETS, server: SERVER, directory,
    })).toEqual([]);
  });

  it('retire manifeste et revendication seulement après suppression', async () => {
    await claimProjectDatabase({ invocationId, projectName: 'desktop', server: SERVER }, directory);
    await writeRunManifest(manifestFor('desktop', invocationId), directory);
    await removeRunManifest(invocationId, 'desktop', directory);
    expect(await readdir(directory)).toEqual([]);
  });
});

describe('sélection des projets par --project', () => {
  it('accepte plusieurs valeurs, les répétitions, la casse et les jokers', () => {
    expect(activeProjectNames(null)).toEqual([...E2E_PROJECT_NAMES]);
    expect(activeProjectNames(requestedProjects(['playwright', 'test', '--project=firefox'])))
      .toEqual(['firefox']);
    expect(activeProjectNames(requestedProjects(['--project', 'mobile', 'webkit'])))
      .toEqual(['mobile', 'webkit']);
    expect(activeProjectNames(requestedProjects(['--project=desktop', 'firefox', '--grep', '@release'])))
      .toEqual(['desktop', 'firefox']);
    expect(activeProjectNames(requestedProjects(['--project=desktop', '--project', 'firefox', '--grep', '@release'])))
      .toEqual(['desktop', 'firefox']);
    expect(activeProjectNames(requestedProjects(['--project=*mobile'])))
      .toEqual(['mobile', 'webkit-mobile']);
    expect(activeProjectNames(requestedProjects(['--project=DESKTOP'])))
      .toEqual(['desktop']);
    expect(() => requestedProjects(['--project=opera'])).toThrow(/inconnu/);
    expect(() => requestedProjects(['--project=nope*'])).toThrow(/inconnu/);
    expect(() => requestedProjects(['--project'])).toThrow(/au moins un nom/);
    expect(() => requestedProjects(['--project', '--grep', '@release'])).toThrow(/au moins un nom/);
  });
});

describe('identifiants d’invocation et de run', () => {
  it('normalise et refuse les identifiants ambigus', () => {
    expect(normalizeRunId('ABC123')).toBe('abc123');
    expect(() => normalizeRunId('run')).toThrow(/Identifiant de run/);
    expect(() => normalizeRunId('run id')).toThrow(/Identifiant de run/);
    expect(() => normalizeRunId('a'.repeat(25))).toThrow(/Identifiant de run/);
    expect(normalizeInvocationId(newInvocationId())).toMatch(/^[a-f0-9]{32}$/);
    expect(() => normalizeInvocationId('abc')).toThrow(/invocation/);
  });
});
