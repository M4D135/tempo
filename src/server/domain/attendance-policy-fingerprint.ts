/** Les rappels ne changent pas un calcul de durée. Conserver l'enveloppe et
 * l'ordre des anciennes propriétés évite de périmer toutes les validations
 * lors de l'ajout des colonnes de rappel. */
export function attendanceCalculationPolicy<T extends object>(policy: T | null | undefined) {
  if (!policy) return null;
  const reminderKeys = new Set(['reminderEnabled', 'reminderDelayMinutes', 'reminderQuietStartMinutes', 'reminderQuietEndMinutes', 'reminderManagerEscalationMinutes']);
  return Object.fromEntries(Object.entries(policy).filter(([key]) => !reminderKeys.has(key)));
}
