/**
 * Construit le nom affiché sans imposer de nom de famille et sans laisser
 * d'espace parasite dans les écrans, exports ou notifications.
 */
export function personDisplayName(firstName: string, lastName?: string | null): string {
  return [firstName.trim(), lastName?.trim()]
    .filter((part): part is string => !!part)
    .join(' ');
}
