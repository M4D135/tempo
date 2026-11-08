/**
 * Rapport G §11 : un script qui écrit sur toutes les organisations nomme sa
 * cible et, hors base de développement locale, exige une confirmation
 * explicite de l'environnement (TEMPO_CONFIRM_…=prod), sur le modèle de
 * scripts/import-dictions.ts. Charger le mauvais fichier d'environnement ne
 * suffit donc plus à écrire en production.
 */
import { assertDestructiveDevelopmentDatabase, assertEnvironmentDatabase, databaseTarget } from '../../src/server/domain/database-target';

export function confirmWriteTarget(
  confirmVariable: string,
  env: Record<string, string | undefined> = process.env,
  log: (line: string) => void = console.log,
): void {
  const databaseUrl = env.DATABASE_URL;
  if (!env.TEMPO_ENV || !databaseUrl) throw new Error('TEMPO_ENV et DATABASE_URL sont indispensables.');
  const environment = assertEnvironmentDatabase(databaseUrl, env.TEMPO_ENV);
  const { hostname, databaseName } = databaseTarget(databaseUrl);
  // Jamais d'identifiant de connexion dans la sortie : environnement, hôte, base.
  log(`Cible : ${environment}, base ${databaseName} sur ${hostname}.`);
  if (environment === 'dev') {
    assertDestructiveDevelopmentDatabase(databaseUrl, environment);
    return;
  }
  if (env[confirmVariable] !== environment) {
    throw new Error(`Écriture sur ${environment} refusée : relancez avec ${confirmVariable}=${environment} pour confirmer la cible.`);
  }
}
