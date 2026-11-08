// Synchronise le catalogue scolaire embarqué dans l'environnement ciblé.
// Le garde-fou de src/server/db vérifie que TEMPO_ENV correspond bien à la
// base de DATABASE_URL avant toute écriture.

import { db } from '../src/server/db';
import { syncOfficialSchoolHolidayCatalogs } from '../src/server/services/school-holidays';

async function main() {
  const result = await syncOfficialSchoolHolidayCatalogs();
  console.log(
    `Vacances scolaires synchronisées : ${result.organizations} organisation(s), `
      + `${result.created} créée(s), ${result.updated} mise(s) à jour, `
      + `${result.removed} retirée(s), ${result.unchanged} inchangée(s).`,
  );
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
  });
