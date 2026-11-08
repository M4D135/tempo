import { describe, expect, it } from 'vitest';
import { defaultTeamPlanningSettings } from '@/server/domain/team-planning';
import { WORKING_TIME_REFERENCES, formatWorkingDuration, withinChangeNotice, workingTimeRules, workingTimeSettingNotices } from '@/server/domain/working-time';

// Constat R2 : message d'aide quand un réglage s'écarte des repères du Code du
// travail. L'écran aide le responsable ; il ne parle jamais de conformité.
describe('constat R2 : messages d’aide des réglages de planning', () => {
  const base = defaultTeamPlanningSettings('2030-04-08');

  it('reprend les valeurs du Code du travail, en avertissement, pour un paramétrage sans les nouvelles clés', () => {
    expect(workingTimeRules(base)).toEqual({ maxAverageWeekMinutes: 2640, averageWeeklyHours: 'warn', maxDayMinutes: 600, dayHours: 'warn', maxConsecutiveDays: 6, consecutiveDays: 'warn',
      minWeeklyRestMinutes: 2100, weeklyRest: 'warn', breakAfterMinutes: 360, minBreakMinutes: 20, break: 'warn', changeNoticeDays: 7 });
    expect(workingTimeSettingNotices(base)).toEqual([]);
    expect(WORKING_TIME_REFERENCES).toMatchObject({ minRestMinutes: 660, maxWeekMinutes: 2880 });
  });

  it('aide quand le repos réglé est sous 660 minutes ou le volume hebdomadaire au-dessus de 2 880', () => {
    expect(workingTimeSettingNotices({ ...base, minRestMinutes: 659 })).toEqual([expect.stringContaining('Le repos quotidien réglé (10 h 59) est inférieur au repère de 11 heures consécutives du Code du travail (article L3131-1).')]);
    expect(workingTimeSettingNotices({ ...base, maxWeekMinutes: 2881 })).toEqual([expect.stringContaining('Le volume hebdomadaire réglé (48 h 01) dépasse le repère de 48 heures du Code du travail (article L3121-20).')]);
    expect(workingTimeSettingNotices({ ...base, minRestMinutes: 660, maxWeekMinutes: 2880 })).toEqual([]);
  });

  it('signale aussi un repère désactivé ou plus permissif, sans jamais affirmer une conformité', () => {
    const notices = workingTimeSettingNotices({ ...base, minRestMinutes: 0, maxWeekMinutes: 10080, maxDayMinutes: 0, maxConsecutiveDays: 12,
      minWeeklyRestMinutes: 1440, minBreakMinutes: 15 });
    expect(notices).toHaveLength(6);
    expect(notices[2]).toContain('Le repère de durée quotidienne est désactivé');
    expect(notices[3]).toContain('Le nombre de jours d’affilée réglé (12) dépasse le repère de 6 jours');
    for (const notice of notices) {
      expect(notice).toContain('Vérifiez qu’un accord ou une dérogation applicable à l’équipe le permet.');
      expect(notice).not.toMatch(/conform|légal|garanti/i);
    }
    expect(workingTimeSettingNotices({ ...base, maxDayMinutes: 720 })).toEqual([expect.stringContaining('jusqu’à 12 heures par accord')]);
  });

  it('constat R6 : aide quand le délai de prévenance est réduit ou désactivé', () => {
    expect(workingTimeSettingNotices({ ...base, changeNoticeDays: 3 })).toEqual([expect.stringContaining('Le délai de prévenance réglé (3 jours) est inférieur au repère de 7 jours : le Code du travail prévoit 7 jours à défaut d’accord pour un changement d’horaires (article L3121-47).')]);
    expect(workingTimeSettingNotices({ ...base, changeNoticeDays: 0 })).toEqual([expect.stringContaining('Le délai de prévenance est désactivé')]);
    expect(workingTimeSettingNotices({ ...base, changeNoticeDays: 10 })).toEqual([]);
  });

  it('constat R6 : la fenêtre de prévenance ne couvre que les services à venir, avant l’échéance', () => {
    const now = '2030-01-01T12:00:00.000Z';
    expect(withinChangeNotice('2030-01-08T11:59:00.000Z', now, 7, 'UTC')).toBe(true);
    expect(withinChangeNotice('2030-01-08T12:00:00.000Z', now, 7, 'UTC')).toBe(false);
    expect(withinChangeNotice('2030-01-01T12:00:00.000Z', now, 7, 'UTC')).toBe(false);
    expect(withinChangeNotice('2030-01-02T12:00:00.000Z', now, 0, 'UTC')).toBe(false);
  });

  it('formate les durées en heures et minutes', () => {
    expect([formatWorkingDuration(600), formatWorkingDuration(400), formatWorkingDuration(2100)]).toEqual(['10 h', '6 h 40', '35 h']);
  });
});
