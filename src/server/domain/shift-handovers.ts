import { isValidISODate } from '@/lib/dates';

export interface ShiftHandoverContent { title: string; instructions: string; incidents: string; followUp: string }
export function parseShiftHandoverContent(input: unknown): ShiftHandoverContent {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Renseignez la relève.');
  const value = input as Record<string, unknown>;
  const text = (key: string, limit: number, required = false) => {
    if (typeof value[key] !== 'string') throw new Error('Le contenu de la relève est invalide.');
    const result = value[key].trim();
    if (result.length > limit || required && !result) throw new Error(key === 'title' ? 'Indiquez un titre de 1 à 160 caractères.' : 'Chaque rubrique accepte au maximum 8 000 caractères.');
    return result;
  };
  const result = { title: text('title', 160, true), instructions: text('instructions', 8_000), incidents: text('incidents', 8_000), followUp: text('followUp', 8_000) };
  if (!result.instructions && !result.incidents && !result.followUp) throw new Error('Renseignez au moins une consigne, un incident ou une action à reprendre.');
  return result;
}
export function validateHandoverDate(date: unknown): asserts date is string {
  if (typeof date !== 'string' || !isValidISODate(date)) throw new Error('Choisissez une journée de relève valide.');
}

export function handoverDateAllowed(date: string, periods: readonly { startDate: string | null; endDate: string | null }[] | null): boolean {
  return periods === null || periods.some((period) => (!period.startDate || period.startDate <= date) && (!period.endDate || period.endDate >= date));
}
