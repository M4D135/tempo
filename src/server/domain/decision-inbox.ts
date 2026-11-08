import { diffDays } from '@/lib/dates';

export type DecisionKind = 'leave' | 'cancellation' | 'shortening' | 'balance';
export type DecisionPriority = 'current' | 'soon' | 'regularize' | 'later';
export const DECISION_KIND_LABELS: Record<DecisionKind, string> = {
  leave: 'Demande d’absence', cancellation: 'Annulation', shortening: 'Raccourcissement', balance: 'Correction de solde',
};
export interface DecisionTiming {
  id: string; kind: DecisionKind; date: string; endDate: string | null; requestedAt: string;
}
export interface DecisionUrgency {
  priority: DecisionPriority; label: string | null; urgent: boolean;
}

/** Une période terminée est à régulariser ; elle n'est jamais encore « en cours ». */
export function decisionUrgency(item: DecisionTiming, today: string): DecisionUrgency {
  const days = diffDays(today, item.date);
  if (item.kind === 'balance') {
    if (days < 0) return { priority: 'regularize', label: 'Effet passé — à régulariser', urgent: true };
    if (days === 0) return { priority: 'current', label: 'Effet aujourd’hui', urgent: true };
  } else {
    if (item.endDate && item.endDate < today) return { priority: 'regularize', label: 'Période terminée — à régulariser', urgent: true };
    if (days < 0) return { priority: 'current', label: 'En cours — à régulariser', urgent: true };
    if (days === 0) return { priority: 'current', label: 'Commence aujourd’hui', urgent: true };
  }
  if (days <= 7) return { priority: 'soon', label: item.kind === 'balance' ? `Effet dans ${days} j` : `Dans ${days} j`, urgent: true };
  return { priority: 'later', label: null, urgent: false };
}
const PRIORITY_ORDER: Record<DecisionPriority, number> = { current: 0, soon: 1, regularize: 2, later: 3 };

/** Ordre stable : en cours, 7 prochains jours, régularisations, puis dates éloignées. */
export function prioritizeDecisions<T extends DecisionTiming>(items: readonly T[], today: string): Array<T & { urgency: DecisionUrgency }> {
  return items.map((item) => ({ ...item, urgency: decisionUrgency(item, today) }))
    .sort((a, b) => PRIORITY_ORDER[a.urgency.priority] - PRIORITY_ORDER[b.urgency.priority]
      || a.date.localeCompare(b.date) || a.requestedAt.localeCompare(b.requestedAt) || a.id.localeCompare(b.id));
}
export function filterDecisions<T extends { kind: DecisionKind; urgency: DecisionUrgency }>(items: readonly T[], kind: DecisionKind | 'all', urgentOnly: boolean): T[] {
  return items.filter((item) => (kind === 'all' || item.kind === kind) && (!urgentOnly || item.urgency.urgent));
}
