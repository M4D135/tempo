import { formatRangeFr } from '@/lib/dates';
import { periodBoundsForYear, periodYearForDate, type LeavePeriodConfig } from '@/server/domain/period';

export function BalancePeriodNote({ date, config }: { date: string; config: LeavePeriodConfig }) {
  const period = periodBoundsForYear(periodYearForDate(date, config), config);
  return <p className="text-xs text-muted">Soldes de l’exercice {formatRangeFr(period.periodStart, period.periodEnd)}. Montants indicatifs selon les règles paramétrées.</p>;
}
