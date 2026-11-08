/** Transfert opérateur hors HTTP ; voir docs/identity-dev-migration.md. */
import 'dotenv/config';
import { readFile, writeFile, lstat, realpath, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { db } from '../src/server/db';
import { exportDevIdentityMapping, migrateExistingDevIdentities, prepareDevIdentityCredentials, prepareIndependentDevCredentials } from '../src/server/services/dev-identity-migration';
import type { PrismaClient } from '../src/generated/prisma/client';
import { DomainError } from '../src/server/services/errors';

function args(argv: string[]) {
  const [mode, ...rest] = argv;
  if (!['export', 'preview', 'apply', 'prepare', 'prepare-independent'].includes(mode ?? '') || rest.length % 2) throw new Error('usage');
  const options = new Map<string, string>();
  const allowed = new Set(['--actor', '--organization', '--users', '--output', '--input', '--host-sha256', '--preview-sha256', '--confirmation']);
  for (let i = 0; i < rest.length; i += 2) {
    if (!allowed.has(rest[i]) || options.has(rest[i]) || !rest[i + 1] || rest[i + 1].startsWith('--')) throw new Error('usage');
    options.set(rest[i], rest[i + 1]);
  }
  const need = (name: string) => { const value = options.get(name); if (!value) throw new Error('usage'); return value; };
  if (mode === 'prepare-independent' && [...options.keys()].some((key) => !['--actor','--organization','--confirmation','--output'].includes(key))) throw new Error('usage');
  return { mode, need };
}
async function readBounded(file: string): Promise<string> {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 1_048_576) throw new Error('file');
  return readFile(file, 'utf8');
}
async function receiptOutput(file: string): Promise<string> {
  const directory = path.dirname(path.resolve(file)), info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0
    || (process.getuid && info.uid !== process.getuid())) throw new Error('receipt-directory');
  // Épingler le parent réel (macOS peut utiliser un alias système /var).
  const parent = await realpath(directory), output = path.join(parent, path.basename(file));
  try { await lstat(output); throw new Error('receipt-exists'); } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  const probe = path.join(parent, `.tempo-receipt-${randomUUID()}.probe`);
  const descriptor = await open(probe, 'wx', 0o600);
  try { await descriptor.sync(); } finally { await descriptor.close(); await unlink(probe); }
  return output;
}
export async function runIdentityDevMigrationCli(argv: string[], hostClient: PrismaClient = db) {
  const { mode, need } = args(argv);
  const identity = { actorId: need('--actor'), organizationId: need('--organization') };
  if (mode === 'export') {
    const parsed: unknown = JSON.parse(await readBounded(need('--users')));
    if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== 'string')) throw new Error('selection');
    const result = await exportDevIdentityMapping({ ...identity, userIds: parsed }, hostClient);
    // Ne jamais écraser une preuve existante. Le SHA provient de CETTE lecture hôte.
    await writeFile(need('--output'), result.contents, { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({ exported: true, hostSha256: result.sha256 }));
  } else if (mode === 'prepare' || mode === 'prepare-independent') {
    // Vérifier parent privé, propriété, accès et absence AVANT tout effet SQL.
    const output = await receiptOutput(need('--output'));
    const result = mode === 'prepare-independent'
      ? await prepareIndependentDevCredentials({ ...identity, confirmation: need('--confirmation') })
      : await prepareDevIdentityCredentials({ ...identity,
        contents: await readBounded(need('--input')), expectedHostSha256: need('--host-sha256'),
      });
    try { await writeFile(output, result.receipt, { mode: 0o600, flag: 'wx' }); }
    catch { throw new DomainError('identity_receipt_unwritten', 'La préparation des connexions a été appliquée en base, mais le reçu n’a pas pu être écrit. Relancer la préparation vers un nouveau fichier privé ; ne pas fabriquer de reçu.', 409); }
    console.log(JSON.stringify({ prepared: true, retiredHashes: result.retiredHashes, revokedSessions: result.revokedSessions }));
  } else {
    const result = await migrateExistingDevIdentities({ ...identity,
      contents: await readBounded(need('--input')), expectedHostSha256: need('--host-sha256'),
      apply: mode === 'apply', expectedPreviewSha256: mode === 'apply' ? need('--preview-sha256') : undefined,
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.conflicts.length) process.exitCode = 1;
  }
}
if (process.argv[1]?.endsWith('/migrate-identity-dev.ts')) runIdentityDevMigrationCli(process.argv.slice(2)).catch((error: unknown) => {
  // Ne jamais reproduire une exception Prisma/connexion : elle peut contenir l'URL.
  console.error(error instanceof DomainError ? error.message
    : 'Migration non exécutée : vérifier arguments, fichier et configuration ; consulter la procédure.');
  process.exitCode = 1;
}).finally(async () => {
  try { await db.$disconnect(); } catch { process.exitCode = 1; }
});
