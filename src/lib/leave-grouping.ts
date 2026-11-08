// Agrégation des demandes de congés consécutives.
//
// Deux demandes forment un même groupe quand il n'y a aucun jour OUVRÉ
// (lundi-vendredi, hors jours fériés) entre la fin de l'une et le début de
// l'autre. Concrètement : un congé finissant vendredi et un autre commençant
// le lundi suivant sont consécutifs (week-end = « collant »). Deux congés
// séparés par un jour ouvré travaillé restent distincts.

import { eachDay, isoWeekday, addDays } from '@/lib/dates';

export interface LeaveLike {
  id: string;
  startDate: string; // ISO YYYY-MM-DD
  endDate: string;
  [k: string]: unknown;
}

export interface LeaveGroup<T extends LeaveLike = LeaveLike> {
  startDate: string;
  endDate: string;
  requests: T[];
  /** Nombre de jours ouvrés (lun-ven) couverts par le groupe, bornes incluses. */
  workDays: number;
}

/** Années (YYYY) touchées par les périodes, triées desc. */
export function extractYears<T extends LeaveLike>(requests: T[]): string[] {
  const years = new Set<string>();
  for (const request of requests) {
    const firstYear = Number(request.startDate.slice(0, 4));
    const lastYear = Number(request.endDate.slice(0, 4));
    for (let year = firstYear; year <= lastYear; year++) {
      years.add(String(year));
    }
  }
  return Array.from(years).sort((a, b) => Number(b) - Number(a));
}

function countWorkDays(from: string, to: string): number {
  if (from > to) return 0;
  let n = 0;
  for (const d of eachDay(from, to)) {
    const wd = isoWeekday(d);
    if (wd >= 1 && wd <= 5) n++; // lun-ven ; jours fériés ignorés (collants)
  }
  return n;
}

/**
 * Y a-t-il au moins un jour ouvré (lun-ven) strictement entre `prevEnd` et
 * `nextStart` ? Si non, les deux demandes sont « collantes » → même groupe.
 */
function hasWorkDayBetween(prevEnd: string, nextStart: string): boolean {
  // Période à examiner : du lendemain de prevEnd à la veille de nextStart.
  const gapStart = addDays(prevEnd, 1);
  const gapEnd = addDays(nextStart, -1);
  if (gapStart > gapEnd) return false; // pas de trou → collant
  for (const d of eachDay(gapStart, gapEnd)) {
    if (isoWeekday(d) >= 1 && isoWeekday(d) <= 5) return true;
  }
  return false;
}

/**
 * Regroupe les demandes consécutives. Le tableau d'entrée DOIT être trié par
 * `startDate` ascendant. Produit des groupes à la plage consolidée, sans jour
 * ouvré travaillé entre les demandes membres. Les chevauchements sont aussi
 * fusionnés.
 */
export function groupConsecutiveLeaves<T extends LeaveLike = LeaveLike>(
  requests: T[],
): LeaveGroup<T>[] {
  if (requests.length === 0) return [];

  const groups: LeaveGroup<T>[] = [];
  let current: LeaveGroup<T> = {
    startDate: requests[0].startDate,
    endDate: requests[0].endDate,
    requests: [requests[0]],
    workDays: countWorkDays(requests[0].startDate, requests[0].endDate),
  };

  for (let i = 1; i < requests.length; i++) {
    const cur = requests[i];
    // Chevauchement ou consécution (pas de jour ouvré entre) → même groupe.
    const overlaps = cur.startDate <= current.endDate;
    const consecutive = !hasWorkDayBetween(current.endDate, cur.startDate);
    if (overlaps || consecutive) {
      if (cur.endDate > current.endDate) current.endDate = cur.endDate;
      if (cur.startDate < current.startDate) current.startDate = cur.startDate;
      current.requests.push(cur);
      current.workDays = countWorkDays(current.startDate, current.endDate);
    } else {
      groups.push(current);
      current = {
        startDate: cur.startDate,
        endDate: cur.endDate,
        requests: [cur],
        workDays: countWorkDays(cur.startDate, cur.endDate),
      };
    }
  }
  groups.push(current);
  return groups;
}
