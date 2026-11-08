import { z } from 'zod';

const severity = z.enum(['WARN', 'BLOCK']).optional();
/** Réglages optionnels : absents, ils valent la référence ci-dessus en
 * avertissement. Une valeur 0 désactive le repère correspondant. */
export const workingTimeSettingsShape = {
  maxAverageWeekMinutes: z.number().int().min(0).max(10080).optional(), averageWeeklyHoursSeverity: severity,
  maxDayMinutes: z.number().int().min(0).max(1440).optional(), dayHoursSeverity: severity,
  maxConsecutiveDays: z.number().int().min(0).max(31).optional(), consecutiveDaysSeverity: severity,
  minWeeklyRestMinutes: z.number().int().min(0).max(10080).optional(), weeklyRestSeverity: severity,
  breakAfterMinutes: z.number().int().min(60).max(1440).optional(), minBreakMinutes: z.number().int().min(0).max(240).optional(), breakSeverity: severity,
  changeNoticeDays: z.number().int().min(0).max(60).optional(),
};
export type WorkingTimeSettings = { [Key in keyof typeof workingTimeSettingsShape]?: z.infer<typeof workingTimeSettingsShape[Key]> };
