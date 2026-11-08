import { periodBoundsForYear, periodYearForDate } from '@/server/domain/period';
import { organizationLeavePeriod } from '@/server/services/leave-period';
import { requireFeatureEnabled } from '@/server/services/feature-configuration';
import { db } from '@/server/db';
import { handleApi } from '@/server/api';
import { buildCsv, csvResponse } from '@/lib/csv';
import { summarize } from '@/server/domain/balance';
import { todayISO } from '@/lib/dates';
import { audit } from '@/server/services/audit';
import { requirePermission } from '@/server/acl/engine';

export const GET = handleApi(async () => {
  const user = await requirePermission('export.all');
  await requireFeatureEnabled(db, user.organizationId, 'exports');

  const period = await organizationLeavePeriod(db, user.organizationId);
  const year = periodYearForDate(todayISO(period.timezone), period.config);
  const bounds = periodBoundsForYear(year, period.config);
  const accounts = await db.leaveBalanceAccount.findMany({
    where: {
      periodStart: bounds.periodStart,
      user: { organizationId: user.organizationId },
      leaveType: { organizationId: user.organizationId },
    },
    include: { user: true, leaveType: true, transactions: true },
  });

  const rows = accounts
    .filter((a) => a.user.status === 'ACTIVE' && a.leaveType.requiresBalance)
    .sort((a, b) => a.user.email.localeCompare(b.user.email))
    .map((a) => {
      const s = summarize(a.transactions.map((t) => ({ type: t.type, quantity: Number(t.quantity) })));
      return [
        a.user.email,
        `${a.user.firstName} ${a.user.lastName}`,
        a.leaveType.label,
        String(year), a.periodStart, a.periodEnd,
        s.entitled.toLocaleString('fr-FR'),
        s.adjusted.toLocaleString('fr-FR'),
        s.reserved.toLocaleString('fr-FR'),
        s.consumed.toLocaleString('fr-FR'),
        s.available.toLocaleString('fr-FR'),
      ];
    });

  await audit({
    organizationId: user.organizationId, actorId: user.id,
    action: 'export.balances', subjectType: 'export', data: { count: rows.length },
  });

  return csvResponse(
    `tempo-soldes-${year}.csv`,
    buildCsv(['Email', 'Collaborateur', 'Type', 'Exercice (année de début)', 'Début', 'Fin', 'Droits', 'Ajustements', 'Réservé', 'Consommé', 'Disponible'], rows),
  );
});
