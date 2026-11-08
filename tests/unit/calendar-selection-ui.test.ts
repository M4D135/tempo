import { describe, expect, it } from 'vitest';
import { calendarSelectionToolbarState } from '@/lib/calendar-selection';

describe('interface de sélection du calendrier', () => {
  it('propose de démarrer puis permet une annulation explicite', () => {
    expect(calendarSelectionToolbarState(false, false)).toEqual({
      mode: 'start',
      label: 'Sélectionner',
      actionable: true,
    });
    expect(calendarSelectionToolbarState(true, false)).toEqual({
      mode: 'cancel',
      label: 'Annuler',
      actionable: true,
    });
  });

  it('présente le choix de fin comme une instruction non comme un bouton trompeur', () => {
    expect(calendarSelectionToolbarState(true, true)).toEqual({
      mode: 'choose_end',
      label: 'Choisissez la fin dans le calendrier',
      actionable: false,
    });
  });
});
