// Preuves de propriété des bases jetables. Une invocation Playwright possède
// un identifiant aléatoire de 128 bits (jamais fourni par l'appelant) :
// - une revendication exclusive (`wx`) est prise AVANT `CREATE DATABASE` ;
// - un manifeste n'est écrit qu'APRÈS la création réussie ;
// - le manifeste contient l'identité non secrète du serveur PostgreSQL ;
// - le nettoyage exige manifeste ET revendication de la même invocation.
// Un fichier d'une autre invocation (même runId), incomplet ou incohérent
// n'accorde jamais de droit de suppression.
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  isE2eProjectName,
  manifestOwnsTarget,
  samePostgresServer,
  type E2eProjectName,
  type E2eProjectTarget,
  type PostgresServerIdentity,
  type RunDatabaseManifest,
} from './project-database';
import { normalizeInvocationId, normalizeRunId } from './run-identity';

const MANIFEST_VERSION = 2;

interface ProjectClaim {
  version: 2;
  invocationId: string;
  projectName: E2eProjectName;
  server: PostgresServerIdentity;
}

export function manifestDirectory(): string {
  return process.env.E2E_RUN_MANIFEST_DIR || join(tmpdir(), 'tempo-e2e-runs');
}

export function manifestFileName(invocationId: string, projectName: E2eProjectName): string {
  return `${normalizeInvocationId(invocationId)}.${projectName}.json`;
}

export function claimFileName(invocationId: string, projectName: E2eProjectName): string {
  return `${normalizeInvocationId(invocationId)}.${projectName}.claim`;
}

async function writeJsonAtomic(file: string, value: unknown, exclusive: boolean): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  if (exclusive) {
    // O_EXCL : deux processus de la même invocation ne peuvent pas revendiquer
    // le même projet, et un résidu d'une invocation antérieure est refusé.
    await writeFile(file, `${JSON.stringify(value)}\n`, { encoding: 'utf8', flag: 'wx' });
    return;
  }
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, 'utf8');
  await rename(temporary, file);
}

// Prend la propriété du projet AVANT toute création. Refuse tout fichier
// préexistant : aucune invocation ne peut hériter d'une preuve antérieure.
export async function claimProjectDatabase(
  input: { invocationId: string; projectName: E2eProjectName; server: PostgresServerIdentity },
  directory = manifestDirectory(),
): Promise<void> {
  const claim: ProjectClaim = {
    version: MANIFEST_VERSION,
    invocationId: normalizeInvocationId(input.invocationId),
    projectName: input.projectName,
    server: input.server,
  };
  try {
    await writeJsonAtomic(join(directory, claimFileName(input.invocationId, input.projectName)), claim, true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(
        'Preuve de propriété déjà présente pour ce projet : refus de réutiliser une invocation. '
        + 'Relancez Playwright (l’identifiant d’invocation est régénéré).',
      );
    }
    throw error;
  }
}

export async function writeRunManifest(
  entry: RunDatabaseManifest,
  directory = manifestDirectory(),
): Promise<void> {
  const manifest: RunDatabaseManifest = {
    ...entry,
    version: MANIFEST_VERSION,
    invocationId: normalizeInvocationId(entry.invocationId),
    runId: normalizeRunId(entry.runId),
  };
  await writeJsonAtomic(
    join(directory, manifestFileName(manifest.invocationId, manifest.projectName)),
    manifest,
    false,
  );
}

export async function releaseProjectClaim(
  invocationId: string,
  projectName: E2eProjectName,
  directory = manifestDirectory(),
): Promise<void> {
  await unlinkIfExists(join(directory, claimFileName(invocationId, projectName)));
}

export async function removeRunManifest(
  invocationId: string,
  projectName: E2eProjectName,
  directory = manifestDirectory(),
): Promise<void> {
  await unlinkIfExists(join(directory, manifestFileName(invocationId, projectName)));
  await unlinkIfExists(join(directory, claimFileName(invocationId, projectName)));
}

async function unlinkIfExists(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

function parseManifest(raw: string): RunDatabaseManifest | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const entry = value as Record<string, unknown>;
  const server = entry.server as Record<string, unknown> | undefined;
  if (
    entry.version !== MANIFEST_VERSION
    || typeof entry.invocationId !== 'string'
    || typeof entry.runId !== 'string'
    || typeof entry.projectName !== 'string'
    || typeof entry.databaseName !== 'string'
    || entry.databaseName === ''
    || !isE2eProjectName(entry.projectName)
    || !server
    || typeof server.host !== 'string'
    || typeof server.port !== 'string'
    || typeof server.user !== 'string'
  ) {
    return null;
  }
  return {
    version: MANIFEST_VERSION,
    invocationId: entry.invocationId,
    runId: entry.runId,
    projectName: entry.projectName,
    databaseName: entry.databaseName,
    server: { host: server.host, port: server.port, user: server.user },
  };
}

function parseClaim(raw: string): ProjectClaim | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const entry = value as Record<string, unknown>;
  const server = entry.server as Record<string, unknown> | undefined;
  if (
    entry.version !== MANIFEST_VERSION
    || typeof entry.invocationId !== 'string'
    || typeof entry.projectName !== 'string'
    || !isE2eProjectName(entry.projectName)
    || !server
    || typeof server.host !== 'string'
    || typeof server.port !== 'string'
    || typeof server.user !== 'string'
  ) {
    return null;
  }
  return {
    version: MANIFEST_VERSION,
    invocationId: entry.invocationId,
    projectName: entry.projectName,
    server: { host: server.host, port: server.port, user: server.user },
  };
}

async function readOwnedManifest(
  fileName: string,
  input: {
    invocationId: string;
    runId: string;
    targets: readonly E2eProjectTarget[];
    server: PostgresServerIdentity;
    directory: string;
  },
): Promise<RunDatabaseManifest | null> {
  let raw: string;
  try {
    raw = await readFile(join(input.directory, fileName), 'utf8');
  } catch {
    return null;
  }
  const manifest = parseManifest(raw);
  if (!manifest) return null;
  if (!manifestOwnsTarget({
    invocationId: input.invocationId,
    runId: input.runId,
    server: input.server,
    manifest,
    targets: input.targets,
  })) {
    return null;
  }
  const claimFile = claimFileName(input.invocationId, manifest.projectName);
  let claimRaw: string;
  try {
    claimRaw = await readFile(join(input.directory, claimFile), 'utf8');
  } catch {
    return null;
  }
  const claim = parseClaim(claimRaw);
  if (!claim) return null;
  if (
    claim.invocationId !== manifest.invocationId
    || claim.projectName !== manifest.projectName
    || !samePostgresServer(claim.server, manifest.server)
    || !samePostgresServer(claim.server, input.server)
  ) {
    return null;
  }
  return manifest;
}

// Retourne uniquement les manifestes effectivement créés par CETTE invocation,
// avec revendication exclusive intacte et cible/ serveur canoniques.
export async function readOwnedManifests(input: {
  invocationId: string;
  runId: string;
  targets: readonly E2eProjectTarget[];
  server: PostgresServerIdentity;
  directory?: string;
}): Promise<RunDatabaseManifest[]> {
  const invocationId = normalizeInvocationId(input.invocationId);
  const runId = normalizeRunId(input.runId);
  const directory = input.directory ?? manifestDirectory();
  let files: string[];
  try {
    files = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const owned: RunDatabaseManifest[] = [];
  for (const fileName of files) {
    if (!fileName.startsWith(`${invocationId}.`) || !fileName.endsWith('.json')) continue;
    const manifest = await readOwnedManifest(fileName, {
      invocationId,
      runId,
      targets: input.targets,
      server: input.server,
      directory,
    });
    if (manifest) owned.push(manifest);
  }
  return owned;
}
