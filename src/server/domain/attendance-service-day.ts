/** Seul un service publié qui contient réellement l’instant peut fournir le
 * jour d’une nouvelle entrée. Aucun rapprochement avec le service le plus
 * proche et aucune tolérance de retard ne sont appliqués. L’appelant fournit
 * uniquement les services actifs publiés de la personne et de son équipe. */
export function publishedAttendanceServiceDate(
  shifts: readonly { date: string; startsAt: number; endsAt: number }[],
  at: number,
): string | null {
  const active = shifts.filter((shift) => shift.startsAt <= at && at < shift.endsAt);
  return active.length === 1 ? active[0].date : null;
}
