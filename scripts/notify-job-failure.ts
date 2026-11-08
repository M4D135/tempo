/**
 * Notification interne d'échec d'une tâche planifiée, appelée par
 * deploy/vps/job-alert.sh (OnFailure). Une notification par unité et par
 * heure aux superadministrateurs actifs, qui voient le bandeau des tâches sur
 * /admin ; s'il n'en existe aucun, aux porteurs actifs de user.manage de
 * chaque organisation (src/server/services/job-failure-alert.ts). Aucun détail
 * technique ni donnée personnelle.
 */
import 'dotenv/config';
import { db } from '../src/server/db';
import { JOB_UNIT_PATTERN, notifyJobFailure } from '../src/server/services/job-failure-alert';

const unit = process.argv[2] ?? '';
// Facultatif : limiter à une organisation (tests) ; l'alerte réelle couvre toute la plateforme.
const organizationId = process.argv[3];
if (!JOB_UNIT_PATTERN.test(unit)) {
  console.error('notify-job-failure: unité invalide');
  process.exit(1);
}

notifyJobFailure({ unit, ...(organizationId ? { organizationIds: [organizationId] } : {}) })
  .then(({ created, fallback }) => console.log(JSON.stringify({ job: 'job.failure.notify', unit, created, fallback })))
  .catch((error: unknown) => {
    console.error(JSON.stringify({ job: 'job.failure.notify', unit, error: error instanceof Error ? error.name : 'Error' }));
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
