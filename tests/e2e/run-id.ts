// Identifiant de run E2E : rend chaque invocation isolée des autres (noms de
// bases jetables) sans dépendre d'un état partagé.
import { newRunId, normalizeRunId } from './run-identity';

// Playwright évalue la configuration dans le processus principal, puis hérite
// cet environnement aux workers, aux serveurs web et au teardown global. Sans
// identifiant imposé par l'appelant, on en génère un une seule fois ici.
function resolveRunId(value: string | undefined): string {
  if (value !== undefined && value !== '') return normalizeRunId(value);
  return newRunId();
}

export const E2E_RUN_ID = resolveRunId(process.env.E2E_RUN_ID);
process.env.E2E_RUN_ID = E2E_RUN_ID;
