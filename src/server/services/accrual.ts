import { db } from '@/server/db';
import { todayISO } from '@/lib/dates';
import { Prisma } from '@/generated/prisma/client';
import { monthlyAccrualPeriod } from '@/server/domain/accrual';
import { creditMonthlyAccrual } from './accrual-entry';
import { withSerializable } from './transactions';

export async function runMonthlyAccrual(effectiveDate: string, organizationId?: string) {
  const month = monthlyAccrualPeriod(effectiveDate);
  const organizations = await db.organization.findMany({
    ...(organizationId ? { where: { id: organizationId } } : {}),
    select: {
      id: true,
      settings: true,
    },
  });
  let posted = 0;
  let skipped = 0;
  // Constat L12 : l'échec d'un compte n'arrête plus le lot ; il est compté et
  // journalisé, et le script sort en erreur à la fin.
  let failed = 0;
  for (const org of organizations) {
    const users = await db.user.findMany({
      where: { organizationId: org.id, status: 'ACTIVE', deletedAt: null },
      select: { id: true },
    });
    const types = await db.leaveType.findMany({
      where: { organizationId: org.id, active: true, policies: { some: { active: true, accrualRate: { not: null } } } },
      include: {
        policies: {
          where: {
            active: true,
            accrualRate: { not: null },
            OR: [{ validFrom: null }, { validFrom: { lte: effectiveDate } }],
            AND: [{ OR: [{ validTo: null }, { validTo: { gte: effectiveDate } }] }],
          },
          orderBy: [{ validFrom: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
          take: 1,
        },
      },
    });
    for (const user of users) {
      for (const type of types) {
        const policy = type.policies[0];
        const rate = Number(policy?.accrualRate ?? 0);
        if (rate <= 0) continue;
        const sourceKey = `monthly-accrual:${org.id}:${user.id}:${type.id}:${month.month}`;
        const execute = () => withSerializable(async (tx) => (await creditMonthlyAccrual(tx,
          { organizationId: org.id, userId: user.id, leaveTypeId: type.id, effectiveDate })) === 'POSTED');
        let didPost = false;
        try {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              didPost = await execute();
              break;
            } catch (error) {
              if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
              // Un concurrent peut gagner la contrainte sourceKey ou créer le
              // même compte. Attendre le rollback puis relire, jamais continuer
              // dans une transaction PostgreSQL déjà avortée.
              const winner = await db.leaveBalanceTransaction.findUnique({ where: { sourceKey }, select: { id: true } });
              if (winner) break;
              if (attempt === 1) throw error;
            }
          }
        } catch (error) {
          failed++;
          const detail = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown } : {};
          console.error(JSON.stringify({ job: 'accrual', organizationId: org.id, userId: user.id, leaveTypeId: type.id, month: month.month,
            error: String(detail.name ?? 'Error'), code: detail.code === undefined ? null : String(detail.code) }));
          continue;
        }
        if (didPost) posted++;
        else skipped++;
      }
    }
  }
  return { posted, skipped, failed };
}

/** Exécution planifiée : uniquement le mois courant de chaque organisation. */
export async function runCurrentMonthlyAccrual() {
  const organizations = await db.organization.findMany({ select: { id: true, timezone: true }, orderBy: { id: 'asc' } });
  const total = { posted: 0, skipped: 0, failed: 0 };
  for (const org of organizations) {
    const result = await runMonthlyAccrual(todayISO(org.timezone), org.id);
    total.posted += result.posted; total.skipped += result.skipped; total.failed += result.failed;
  }
  return total;
}
