// À exécuter sur la machine qui héberge la PROD. Le fichier de clé et les
// agrégations intermédiaires restent locaux ; la sortie ne contient aucune PII.
import { readFile, stat, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import pg from 'pg';
import { assertEnvironmentDatabase, databaseTarget } from '../src/server/domain/database-target';
import { captureBusinessFingerprint } from './lib/business-fingerprint';

async function main() {
  const args = process.argv.slice(2);
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    if (!['--key-file', '--output', '--since'].includes(name) || options.has(name) || !args[index + 1]) {
      throw new Error('invalid_arguments');
    }
    options.set(name, args[index + 1]);
  }
  const keyFile = options.get('--key-file');
  const output = options.get('--output');
  const since = options.get('--since');
  if (!keyFile || !output || !isAbsolute(keyFile) || !isAbsolute(output)) throw new Error('absolute_paths_required');
  if (since && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(since) || !Number.isFinite(Date.parse(since)))) {
    throw new Error('invalid_since');
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl || process.env.TEMPO_ENV !== 'prod') throw new Error('production_environment_required');
  assertEnvironmentDatabase(databaseUrl, 'prod');
  if (!['127.0.0.1', 'localhost', '::1'].includes(databaseTarget(databaseUrl).hostname)) throw new Error('local_database_required');
  const keyMetadata = await stat(keyFile);
  if (!keyMetadata.isFile() || (keyMetadata.mode & 0o077) !== 0) throw new Error('private_key_file_required');
  const key = await readFile(keyFile);
  if (key.length !== 32) throw new Error('key_must_contain_32_bytes');
  const client = new pg.Client({ connectionString: databaseUrl, application_name: 'tempo-business-fingerprint', connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const proof = await captureBusinessFingerprint(client, key, since);
    await writeFile(output, JSON.stringify(proof, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log('Empreintes globales enregistrées ; aucune ligne métier exportée.');
  } finally {
    key.fill(0);
    await client.end();
  }
}

main().catch(() => {
  // Ne pas recopier d'erreur pilote/URL/argument dans un journal partagé.
  console.error('Empreintes non produites : vérifier la cible PROD locale, les chemins privés et les délais SQL. Aucune restauration déclenchée.');
  process.exitCode = 1;
});
