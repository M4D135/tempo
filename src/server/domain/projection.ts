import { tempo } from '@/server/tempo';

export function calculateProjection(input: {
  available: number;
  futureAccrual: number;
  scenarioDays?: number;
  carryoverLimit: number | null;
}) {
  return tempo<{ projectedBalance: number; lostDays: number }>('calculateProjection', [
    input.available, input.futureAccrual, input.scenarioDays ?? 0, input.carryoverLimit,
  ]);
}
