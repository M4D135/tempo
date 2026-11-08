import 'dotenv/config';
import { db } from '../src/server/db';
import { runProjectionAlerts } from '../src/server/services/projection';
import { runTrackedJob } from './lib/job-run';

runTrackedJob('projection', async () => {
  const { sent } = await runProjectionAlerts();
  console.log(`Projection : ${sent} alerte(s) traitée(s).`);
  return { summary: { sent } };
}).finally(() => db.$disconnect());
