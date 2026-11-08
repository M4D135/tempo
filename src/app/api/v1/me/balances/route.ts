import { db } from '@/server/db';
import { organizationLeavePeriod } from '@/server/services/leave-period';
import { handleApi } from '@/server/api';
import { requireUser } from '@/server/auth';
import { getBalances } from '@/server/services/balances';
import { todayISO } from '@/lib/dates';

export const GET = handleApi(async () => {
  const user = await requireUser();
  const balancePeriod = await organizationLeavePeriod(db, user.organizationId);
  const balanceDate = todayISO(balancePeriod.timezone);
  const balances = await getBalances(user.id, balanceDate, undefined, user.organizationId);
  return Response.json({
    items: balances.map((b) => ({
      leaveType: { id: b.leaveType.id, code: b.leaveType.code, label: b.leaveType.label, unit: b.leaveType.unit },
      period: { start: b.account.periodStart, end: b.account.periodEnd },
      ...b.summary,
    })),
  });
});
