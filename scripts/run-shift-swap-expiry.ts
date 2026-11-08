import 'dotenv/config';
import { db } from '../src/server/db';
import { expireShiftSwaps } from '../src/server/services/shift-exchanges';
import { runTrackedJob } from './lib/job-run';
import { jobErrorCode } from '../src/server/domain/job-runs';

runTrackedJob('shift-swap-expiry', async () => {
  const totals = { examined: 0, invalidated: 0, failed: 0 };
  const now = new Date();
  // Un lot par organisation évite qu’une grande file bloque les autres tenants.
  // Le timeout de l’unité borne l’ensemble ; toute expiration est idempotente.
  const organizations = await db.organization.findMany({ select: { id: true }, orderBy: { id: 'asc' } });
  for (const { id } of organizations) {
    const result = await expireShiftSwaps(id, { now, limit: 200 });
    for (const key of ['examined', 'invalidated', 'failed'] as const) totals[key] += result[key];
  }
  console.log(JSON.stringify(totals));
  return { summary: totals, failed: totals.failed > 0 };
}, { logError: (error) => console.error(JSON.stringify({ code: jobErrorCode(error) })) }).finally(() => db.$disconnect());
