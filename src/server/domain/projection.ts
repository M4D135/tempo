export function calculateProjection(input: {
  available: number;
  futureAccrual: number;
  scenarioDays?: number;
  carryoverLimit: number | null;
}) {
  const projectedBalance = input.available + input.futureAccrual - (input.scenarioDays ?? 0);
  const lostDays = input.carryoverLimit == null
    ? 0
    : Math.max(0, projectedBalance - input.carryoverLimit);
  return { projectedBalance, lostDays };
}
