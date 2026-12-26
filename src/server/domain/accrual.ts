import { tempo } from '@/server/tempo';

export const ACCRUAL_CATCHUP_MAX_MONTHS = 12;
export const ACCRUAL_CATCHUP_MAX_ROWS = 500;
export interface AccrualCatchupInput { fromMonth: string; toMonth: string; userId?: string; leaveTypeId?: string }

export function monthlyAccrualPeriod(effectiveDate: string) {
  return tempo<{ month: string; start: string; endExclusive: string }>('monthlyAccrualPeriod', effectiveDate);
}

export function accrualCatchupMonths(input: AccrualCatchupInput, latestMonth: string): string[] {
  return tempo('accrualCatchupMonths', [input, latestMonth]);
}
