export type TeamEventRecurrence = 'NONE' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';

export const TEAM_EVENT_RECURRENCE_LABELS: Record<TeamEventRecurrence, string> = {
  NONE: 'Une seule fois',
  WEEKLY: 'Toutes les semaines',
  MONTHLY: 'Tous les mois',
  YEARLY: 'Tous les ans',
};

export function teamEventPartLabel(
  occurrence: {
    startDate: string;
    endDate: string;
    startPart: 'FULL' | 'MORNING' | 'AFTERNOON';
    endPart: 'FULL' | 'MORNING' | 'AFTERNOON';
  },
  date: string,
): string {
  if (occurrence.startDate === occurrence.endDate) {
    if (occurrence.startPart === 'MORNING') return 'Matin';
    if (occurrence.startPart === 'AFTERNOON') return 'Après-midi';
    return 'Toute la journée';
  }
  if (date === occurrence.startDate && occurrence.startPart === 'AFTERNOON') {
    return 'À partir de l’après-midi';
  }
  if (date === occurrence.endDate && occurrence.endPart === 'MORNING') {
    return 'Jusqu’à midi';
  }
  return 'Toute la journée';
}
