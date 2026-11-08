import 'dotenv/config';
import { db } from '../src/server/db';
import { drainEmailOutbox } from '../src/server/services/email-outbox';
import { emailOutboxOutcome } from './lib/job-outcomes';
import { runTrackedJob } from './lib/job-run';

// Une reprise programmée n'est pas un échec de la tâche : seul un envoi
// définitivement en échec, ou une exception, rend un code de sortie non nul.
runTrackedJob('email-outbox', async () => {
  const result = await drainEmailOutbox();
  console.log(JSON.stringify({ job: 'email.outbox', ...result }));
  return emailOutboxOutcome(result);
}, {
  logError: (error: unknown) => {
    const detail = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown } : {};
    // Nom et code seulement : jamais le message, qui peut contenir une adresse.
    console.error(JSON.stringify({ job: 'email.outbox', error: 'database_or_worker_failed', name: String(detail.name ?? 'Error'), code: detail.code === undefined ? null : String(detail.code) }));
  },
}).finally(() => db.$disconnect());
