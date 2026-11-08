import 'dotenv/config';
import { db } from '../src/server/db';
import { runGlobalRetentionPurge, runRetentionPurge } from '../src/server/services/retention';
import { RETENTION_CATEGORY_LABELS, type RetentionCategory } from '../src/server/domain/retention';
import { runTrackedJob, type JobOutcome } from './lib/job-run';

async function purge(dryRun: boolean): Promise<JobOutcome> {
  const orgs = await db.organization.findMany({ select: { id: true, name: true } });
  let totalPurged = 0;
  for (const org of orgs) {
    const result = await runRetentionPurge(org.id, { dryRun });
    const entries = Object.entries(result.purged) as Array<[RetentionCategory, number]>;
    totalPurged += entries.reduce((sum, [, count]) => sum + count, 0);
    const details = entries.map(([category, count]) => `${count} ${RETENTION_CATEGORY_LABELS[category].toLowerCase()}`).join(', ');
    console.log(org.name + ' : ' + details + (dryRun ? ' à purger.' : ' purgés.'));
  }
  // Constat T5 : les échecs de connexion sans organisation ont leur propre purge.
  const global = await runGlobalRetentionPurge({ dryRun });
  totalPurged += global.purged.auditEvents + global.purged.jobRuns;
  console.log('Hors organisation : ' + global.purged.auditEvents + ' événements d’audit' + (dryRun ? ' à purger.' : ' purgés.'));
  console.log('Suivi des tâches planifiées : ' + global.purged.jobRuns + ' exécutions de plus de 90 jours' + (dryRun ? ' à purger.' : ' purgées.'));
  console.log('Total : ' + totalPurged + (dryRun ? ' lignes à purger (simulation).' : ' lignes purgées.'));
  return { summary: { organizations: orgs.length, purged: totalPurged, globalAuditEvents: global.purged.auditEvents, jobRuns: global.purged.jobRuns } };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== '--dry-run')) {
    throw new Error('Option inconnue. Utilisation : tsx scripts/run-retention.ts [--dry-run]');
  }
  if (args.includes('--dry-run')) {
    // Une simulation n'est pas une exécution de la tâche : rien au suivi JobRun.
    console.log('Simulation de rétention : aucune donnée ne sera modifiée.');
    await purge(true);
    return;
  }
  await runTrackedJob('retention', () => purge(false));
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => db.$disconnect());
