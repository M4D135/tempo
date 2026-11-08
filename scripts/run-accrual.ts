import 'dotenv/config';
import { db } from '../src/server/db';
import { runCurrentMonthlyAccrual } from '../src/server/services/accrual';
import { accrualOutcome } from './lib/job-outcomes';
import { runTrackedJob } from './lib/job-run';

runTrackedJob('accrual', async () => {
  const result = await runCurrentMonthlyAccrual();
  console.log(`Acquisition : ${result.posted} écriture(s), ${result.skipped} ignorée(s), ${result.failed} échec(s).`);
  return accrualOutcome(result);
}).finally(() => db.$disconnect());
