export type CalendarSelectionToolbarMode = 'start' | 'cancel' | 'choose_end';

export interface CalendarSelectionToolbarState {
  mode: CalendarSelectionToolbarMode;
  label: string;
  actionable: boolean;
}

/**
 * Le texte « choisir la fin » est une instruction, pas une action d'annulation.
 * Cette décision pure évite de rendre un bouton dont le libellé contredit
 * l'effet réel.
 */
export function calendarSelectionToolbarState(
  enabled: boolean,
  hasAnchor: boolean,
): CalendarSelectionToolbarState {
  if (!enabled) {
    return { mode: 'start', label: 'Sélectionner', actionable: true };
  }
  if (!hasAnchor) {
    return { mode: 'cancel', label: 'Annuler', actionable: true };
  }
  return {
    mode: 'choose_end',
    label: 'Choisissez la fin dans le calendrier',
    actionable: false,
  };
}
