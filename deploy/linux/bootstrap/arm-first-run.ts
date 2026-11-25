// Pose (ou relit) la porte de première installation, DANS le conteneur applicatif.
//
// Appelé par tempo-bootstrap.sh quand l'instance a été installée avec
// « --first-run-setup » : au lieu de créer l'administrateur de production, il
// arme l'assistant « /premiere-installation » de Tempo. Comme le reste de
// l'amorçage, ce script n'invente aucune règle : il passe par le service du
// produit (src/server/services/first-run-setup.ts) et par ses gardes.
//
// Le code d'installation n'entre jamais ici : seule son EMPREINTE SHA-256 est
// transmise, par l'environnement (TEMPO_FIRST_RUN_CODE_HASH).
//
// Usage :
//   TEMPO_FIRST_RUN_CODE_HASH=<sha256> node --import tsx \
//     deploy/linux/bootstrap/arm-first-run.ts --organization tempo
//   node --import tsx deploy/linux/bootstrap/arm-first-run.ts --status
//
// Sortie standard, une ligne lue par l'appelant :
//   first-run: armed | already-armed | rearmed | already-completed
//   first-run: absent | pending | closed            (avec --status)
import { db } from '@/server/db';
import { armFirstRunSetup, getFirstRunState } from '@/server/services/first-run-setup';
import { DomainError } from '@/server/services/errors';

function fail(message: string): never {
  throw new Error(message);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === '--status') {
    console.log(`first-run: ${await getFirstRunState()}`);
    return;
  }
  if (argv.length !== 2 || argv[0] !== '--organization' || !argv[1]) {
    fail('usage : arm-first-run.ts --organization <identifiant> | --status');
  }
  const codeHash = (process.env.TEMPO_FIRST_RUN_CODE_HASH ?? '').trim();
  if (!codeHash) fail('TEMPO_FIRST_RUN_CODE_HASH absent.');
  const outcome = await armFirstRunSetup({ codeHash, organizationSlug: argv[1]!.trim().toLowerCase() });
  console.log(`first-run: ${outcome}`);
}

main()
  .catch((error) => {
    console.error(`première installation : échec — ${error instanceof DomainError || error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
