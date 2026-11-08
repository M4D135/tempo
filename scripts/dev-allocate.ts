import { periodBoundsForYear, periodYearForDate } from '../src/server/domain/period';
import { organizationLeavePeriod } from '../src/server/services/leave-period';
import { todayISO } from '../src/lib/dates';
/**
 * Allocation de soldes CP pour la base dev (équivalent de l'action admin
 * « allocation groupée »). Sans option : exercice courant dans le fuseau de l’organisation.
 * Usage : pnpm exec tsx scripts/dev-allocate.ts [--year AAAA]
 */
import 'dotenv/config';
import { db } from '../src/server/db';
import { ensureAccount, postTransaction } from '../src/server/services/balances';
import { assertDestructiveDevelopmentDatabase } from '../src/server/domain/database-target';
import { withSerializable } from '../src/server/services/transactions';
import { audit } from '../src/server/services/audit';
import { devAllocationYear } from './dev-allocation-options';

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  const args = process.argv.slice(2);
  devAllocationYear(args, 'UTC'); // Valider les options avant tout accès à la base.
  if (!databaseUrl) throw new Error('DATABASE_URL manquant.');
  if (process.env.TEMPO_ENV !== 'dev') throw new Error('Allocation synthétique réservée à TEMPO_ENV=dev.');
  assertDestructiveDevelopmentDatabase(databaseUrl, process.env.TEMPO_ENV);

  const organizations = await db.organization.findMany({
    orderBy: { createdAt: 'asc' },
    select: { id: true, name: true, timezone: true },
  });
  let allocated = 0;

  for (const organization of organizations) {

    const cp = await db.leaveType.findFirst({
      where: { organizationId: organization.id, code: 'CP', active: true },
    });
    if (!cp) {
      console.warn(`Type CP absent dans « ${organization.name} » : organisation ignorée.`);
      continue;
    }
    const actor = await db.user.findFirst({
      where: {
        organizationId: organization.id,
        status: 'ACTIVE',
        deletedAt: null,
        OR: [
          { isSuperAdmin: true },
          {
            roleAssignments: {
              some: {
                role: {
                  organizationId: organization.id,
                  permissions: { array_contains: ['balance.allocate'] },
                },
              },
            },
          },
        ],
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    if (!actor) {
      throw new Error(`Aucun acteur avec « balance.allocate » dans « ${organization.name} ».`);
    }
    const users = await db.user.findMany({
      where: { organizationId: organization.id, status: 'ACTIVE', deletedAt: null },
      select: { id: true },
    });

    const allocation = await withSerializable(async (tx) => {
      const period = await organizationLeavePeriod(tx, organization.id);
      const year = args.length ? devAllocationYear(args, period.timezone) : periodYearForDate(todayISO(period.timezone), period.config);
      const effectiveDate = periodBoundsForYear(year, period.config).periodStart;
      let changed = 0;
      for (const u of users) {
        const account = await ensureAccount(tx, u.id, cp.id, year);
        const dup = await tx.leaveBalanceTransaction.findFirst({
          where: { accountId: account.id, type: 'ALLOCATION', quantity: 25, effectiveDate },
        });
        if (dup) continue;
        await postTransaction(tx, {
          accountId: account.id,
          type: 'ALLOCATION',
          quantity: 25,
          effectiveDate,
          reason: `Allocation annuelle ${year}`,
          sourceKey: `dev-allocation:${account.id}:${year}`,
          createdById: actor.id,
        });
        changed++;
      }
      if (changed) await audit({ organizationId: organization.id, actorId: actor.id,
        action: 'balance.dev_allocation', subjectType: 'Organization', subjectId: organization.id,
        data: { year, accounts: changed, quantity: 25 } }, tx);
      return { changed, year };
    });
    allocated += allocation.changed;
    console.log(`« ${organization.name} », ${allocation.year} : ${users.length} utilisateur(s) contrôlé(s).`);
  }
  console.log(`Allocation 25j CP : ${allocated} nouvelle(s) écriture(s).`);
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => db.$disconnect());
