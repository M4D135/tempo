// Vérification de la garde de cible de base du PRODUIT, appelée par le harnais
// d'intégration et par l'exploitant.
//
// Ce script n'implémente AUCUNE règle : il importe assertEnvironmentDatabase de
// src/server/domain/database-target.ts et lui soumet exactement la même URL que
// l'application. Un harnais qui rejouerait la logique du garde ne prouverait
// rien sur le garde.
//
// L'URL fournie est synthétique : le mot de passe y est un jeton sans valeur, la
// garde ne fait que la parser. Aucun secret réel ne transite ici.
//
// Usage :
//   node --import tsx deploy/linux/bootstrap/check-db-target.ts \
//     --url postgresql://u:x@127.0.0.1:5432/tempo_dev_test --env dev --expect accept
import { assertEnvironmentDatabase, DatabaseTargetError } from '@/server/domain/database-target';

function fail(message: string): never {
  console.error(`db-target-check: ${message}`);
  process.exit(1);
}

function parseArgs(argv: string[]): { url: string; env: string; expect: 'accept' | 'reject' } {
  const options = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith('--') || !value || value.startsWith('--')) fail(`argument invalide : ${key ?? '(vide)'}`);
    if (options.has(key)) fail(`argument dupliqué : ${key}`);
    options.set(key, value);
  }
  const url = options.get('--url');
  const env = options.get('--env');
  const expect = options.get('--expect');
  if (!url || !env) fail('--url et --env sont obligatoires.');
  if (expect !== 'accept' && expect !== 'reject') fail("--expect doit valoir « accept » ou « reject ».");
  return { url, env, expect };
}

function main() {
  const { url, env, expect } = parseArgs(process.argv.slice(2));
  let accepted = true;
  let reason = '';
  try {
    assertEnvironmentDatabase(url, env);
  } catch (error) {
    accepted = false;
    reason = error instanceof DatabaseTargetError ? error.message : String(error);
  }
  if (accepted !== (expect === 'accept')) {
    fail(`cible ${accepted ? 'acceptée' : `refusée (${reason})`} alors qu'elle devait être ${expect === 'accept' ? 'acceptée' : 'refusée'} : TEMPO_ENV=${env}`);
  }
  console.log(`db-target-check: ${expect === 'accept' ? 'acceptée' : 'refusée comme attendu'} (TEMPO_ENV=${env})`);
}

main();
