import 'dotenv/config';
import { db } from '../src/server/db';
import { runAttendanceReminders } from '../src/server/services/attendance-reminders';
import { reminderOutcome } from './lib/job-outcomes';
import { runTrackedJob } from './lib/job-run';

runTrackedJob('attendance-reminders', async () => {
  const result = await runAttendanceReminders();
  console.log(`Rappels de pointage : ${result.sent} créé(s), ${result.skipped} ignoré(s), ${result.errors} erreur(s).`);
  return reminderOutcome(result);
}, { logError: () => console.error('Le traitement des rappels de pointage a échoué.') }).finally(() => db.$disconnect());
