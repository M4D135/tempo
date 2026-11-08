// Constat L4 : un calcul de durée refuse une année sans aucun férié. Un
// calendrier synthétique « sans férié » reçoit donc, pour chaque année utile,
// un repère posé un samedi : l'année est couverte, et aucune durée d'un rythme
// lundi→vendredi ne change.
import { addDays, isoWeekday, todayISO } from '@/lib/dates';

export function saturdayMarkers(years: readonly number[]) {
  return years.map((year) => {
    let date = `${year}-01-01`;
    while (isoWeekday(date) !== 6) date = addDays(date, 1);
    return { date, name: 'Repère synthétique (samedi)' };
  });
}

/** Années autour d'aujourd'hui (et d'éventuelles années fixes du test). */
export function yearsAroundToday(extra: readonly number[] = []) {
  const year = Number(todayISO().slice(0, 4));
  return [...new Set([year - 1, year, year + 1, year + 2, ...extra])];
}

/**
 * Premier jour du lundi au vendredi à partir de `date` : avec les seuls repères
 * du samedi, c'est un jour travaillé quel que soit le jour d'exécution.
 */
export function weekdayOnOrAfter(date: string): string {
  let day = date;
  while (isoWeekday(day) > 5) day = addDays(day, 1);
  return day;
}
