export type LeaveFormPart = 'FULL' | 'MORNING' | 'AFTERNOON';
export type LeaveSelectionHalf = 'MORNING' | 'AFTERNOON';
export type LeaveSelectionPoint = { date: string; half: LeaveSelectionHalf };

/**
 * Garde les bornes de demi-journée dans les combinaisons acceptées par le
 * moteur métier quand l'utilisateur modifie la plage de dates.
 *
 * Sur une journée unique, les deux bornes doivent être identiques. Sur
 * plusieurs jours, le premier jour ne peut pas être « matin uniquement » et
 * le dernier ne peut pas être « après-midi uniquement ».
 */
export function normalizeLeaveParts(
  startDate: string,
  endDate: string,
  startPart: LeaveFormPart,
  endPart: LeaveFormPart,
  preferredSinglePart?: LeaveFormPart,
): { startPart: LeaveFormPart; endPart: LeaveFormPart } {
  if (startDate === endDate) {
    const part = preferredSinglePart
      ?? (startPart === endPart ? startPart : 'FULL');
    return { startPart: part, endPart: part };
  }

  return {
    startPart: startPart === 'MORNING' ? 'FULL' : startPart,
    endPart: endPart === 'AFTERNOON' ? 'FULL' : endPart,
  };
}

/**
 * Transforme deux cases du calendrier (matin/après-midi) en bornes valides
 * pour le moteur métier, quel que soit l'ordre dans lequel elles sont choisies.
 */
export function leaveRangeFromSelection(
  anchor: LeaveSelectionPoint,
  target: LeaveSelectionPoint,
): {
  startDate: string;
  endDate: string;
  startPart: LeaveFormPart;
  endPart: LeaveFormPart;
} {
  const key = (point: LeaveSelectionPoint) =>
    `${point.date}-${point.half === 'MORNING' ? '0' : '1'}`;
  const [first, last] = key(anchor) <= key(target)
    ? [anchor, target]
    : [target, anchor];

  if (first.date === last.date) {
    const part: LeaveFormPart = first.half === last.half ? first.half : 'FULL';
    return {
      startDate: first.date,
      endDate: last.date,
      startPart: part,
      endPart: part,
    };
  }

  return {
    startDate: first.date,
    endDate: last.date,
    startPart: first.half === 'AFTERNOON' ? 'AFTERNOON' : 'FULL',
    endPart: last.half === 'MORNING' ? 'MORNING' : 'FULL',
  };
}
