import 'dotenv/config';
import { db } from '../src/server/db';
import { runCurrentRecharges } from '../src/server/services/recharge-programs';
import { runTrackedJob } from './lib/job-run';

runTrackedJob('recharge', async () => {
  const result = await runCurrentRecharges();
  console.log(
    `Recharges : ${result.executed} occurrence(s) exécutée(s), ${result.posted} écriture(s), `
    + `${result.skipped} ignorée(s), ${result.failed} échec(s), ${result.deferred} différée(s), `
    + `${result.programsFailed} programme(s) suspendu(s) ou en erreur.`,
  );
  const summary: Record<string, number> = {
    executed: result.executed,
    posted: result.posted,
    skipped: result.skipped,
    failed: result.failed,
    deferred: result.deferred,
    programs_failed: result.programsFailed,
  };
  return { summary, failed: result.failed > 0 || result.programsFailed > 0 };
}).finally(() => db.$disconnect());
