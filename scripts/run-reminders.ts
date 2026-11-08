import 'dotenv/config';
import { db } from '../src/server/db';
import { runAllReminders } from '../src/server/services/reminders';
import { reminderOutcome } from './lib/job-outcomes';
import { runTrackedJob } from './lib/job-run';

runTrackedJob('reminders', async () => {
  const result = await runAllReminders();
  console.log(`Rappels : ${result.sent} envoyé(s), ${result.skipped} ignoré(s), ${result.errors} erreur(s).`);
  return reminderOutcome(result);
}).finally(() => db.$disconnect());
