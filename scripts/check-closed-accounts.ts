import { parseLeavePeriod, periodBoundsForYear } from '../src/server/domain/period';
/**
 * Contrôle des exercices clos, en LECTURE SEULE : liste les comptes clos
 * (verrouillés, ou d'une année dont la clôture est terminée pour
 * l'organisation) dont la somme signée des écritures n'est pas nulle.
 *
 * Le nouveau modèle de clôture ramène cette somme à zéro et l'y maintient.
 * Un compte listé a donc été clos par l'ancien modèle (report crédité sur
 * N+1 sans être débité de N), ou révèle une anomalie.
 *
 * Aucune réparation automatique : David décide au vu de la liste.
 *
 * Usage :
 *   npx tsx scripts/check-closed-accounts.ts [--organization <slug>] [--json]
 */
import 'dotenv/config';
import { db } from '../src/server/db';

interface Finding {
  organization: string;
  userId: string;
  userName: string;
  leaveType: string;
  year: number;
  sum: number;
  locked: boolean;
  lockedAt: string | null;
  model: 'nouveau' | 'ancien';
}

function parseArgs(argv: string[]) {
  const index = argv.indexOf('--organization');
  return { slug: index >= 0 ? argv[index + 1] ?? null : null, json: argv.includes('--json') };
}

async function main() {
  const { slug, json } = parseArgs(process.argv.slice(2));
  const organizations = await db.organization.findMany({ where: slug ? { slug } : {}, orderBy: { name: 'asc' }, select: { id: true, name: true, settings: true } });
  const findings: Finding[] = [];
  for (const organization of organizations) {
    const closedYears = (await db.closeoutRun.findMany({ where: { organizationId: organization.id, status: 'COMPLETED' }, select: { year: true } }))
      .map((run) => periodBoundsForYear(run.year, parseLeavePeriod(organization.settings)).periodStart);
    const accounts = await db.leaveBalanceAccount.findMany({
      where: { user: { organizationId: organization.id }, OR: [{ locked: true }, { periodStart: { in: closedYears } }] },
      select: { id: true, periodStart: true, locked: true, lockedAt: true,
        user: { select: { id: true, firstName: true, lastName: true } }, leaveType: { select: { code: true } } },
    });
    for (const account of accounts) {
      const year = Number(account.periodStart.slice(0, 4));
      const total = await db.leaveBalanceTransaction.aggregate({ where: { accountId: account.id }, _sum: { quantity: true } });
      const sum = Number(total._sum.quantity ?? 0);
      if (sum === 0) continue;
      const closedByNewModel = await db.leaveBalanceTransaction.count({ where: { accountId: account.id, sourceKey: { startsWith: `closeout:${year}:${account.id}:` } } });
      findings.push({ organization: organization.name, userId: account.user.id, userName: `${account.user.firstName} ${account.user.lastName}`,
        leaveType: account.leaveType.code, year, sum, locked: account.locked, lockedAt: account.lockedAt?.toISOString() ?? null,
        model: closedByNewModel ? 'nouveau' : 'ancien' });
    }
  }

  if (json) {
    console.log(JSON.stringify(findings, null, 2));
    return;
  }
  if (!findings.length) {
    console.log(`Aucun compte clos à somme non nulle (${organizations.length} organisation(s) contrôlée(s)).`);
    return;
  }
  console.log(`${findings.length} compte(s) clos à somme non nulle :`);
  for (const row of findings) {
    console.log(`  ${row.organization} · ${row.userName.padEnd(28)} ${row.leaveType.padEnd(10)} ${row.year}  somme ${row.sum.toLocaleString('fr-FR').padStart(6)}  `
      + `${row.locked ? `verrouillé le ${row.lockedAt?.slice(0, 10) ?? '?'}` : 'année clôturée, compte non verrouillé'}  clôture : ${row.model} modèle`);
  }
  console.log('Aucune réparation automatique : à examiner avant tout déploiement du nouveau modèle.');
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => db.$disconnect());
