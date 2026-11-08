/**
 * Prépare le magasin d'identités de l'environnement HÔTE avant la bascule
 * partagée : chaque compte actif déjà présent reçoit un sujet reprenant son
 * empreinte bcrypt existante. Aucun mot de passe n'est demandé ni saisi, aucune
 * empreinte n'est inventée ; un conflit d'adresse est signalé, jamais écrasé.
 *
 * Idempotent : relancer la commande ne modifie pas ce qui est déjà rattaché.
 * Réservé au processus déclaré hôte (TEMPO_IDENTITY_AUTHORITY=shared +
 * TEMPO_IDENTITY_AUTHORITY_HOST=1) : un client DEV ne peut pas l'exécuter.
 */
import 'dotenv/config';
import { db } from '../src/server/db';
import { migrateExistingHostCredentials } from '../src/server/services/identity-admin';
import { DomainError } from '../src/server/services/errors';

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const report = await migrateExistingHostCredentials({ dryRun });
  console.log(
    `${dryRun ? 'Simulation' : 'Préparation'} du magasin d’identités : `
    + `${report.scanned} compte(s) examiné(s), ${report.migrated} préparé(s), `
    + `${report.skipped} ignoré(s), ${report.conflicts} conflit(s), ${report.failed} échec(s).`,
  );
  if (report.conflicts > 0) {
    console.log('Conflits : une identité porte déjà cette adresse avec une autre empreinte. À trancher dans l’environnement principal avant activation.');
  }
  // Un conflit non tranché empêche la bascule : la simulation doit être aussi
  // exigeante que l'exécution réelle, sinon elle annoncerait un feu vert faux.
  if (report.conflicts > 0 || report.failed > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error instanceof DomainError
      ? error.message
      : 'Préparation des identités impossible. Vérifiez la configuration et la disponibilité de la base.');
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
