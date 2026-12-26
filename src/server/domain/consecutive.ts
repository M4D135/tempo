// Fusion des demandes de congé consécutives en blocs continus.
//
// Un employé pose souvent ses congés par tranches (une demande par semaine,
// ou une prolongation). Pour l'affichage « Prochaine absence », des demandes
// approuvées qui se touchent (fin d'une demande + 1 jour = début de la
// suivante) forment un seul bloc : on affiche la plage complète et la durée
// totale, pas « 1 jour » à la chaîne.
//
// Moteur pur : aucune I/O, dates civiles YYYY-MM-DD.

import { addDays } from '@/lib/dates';
import { tempo } from '@/server/tempo';
import type { DayPart } from './duration';

export interface ConsecutiveRequest {
  id: string;
  startDate: string;
  endDate: string;
  /** Quantité facturée (jours, demi-journées incluses). */
  chargedQuantity: number;
}

export interface ConsecutiveBlock {
  /** Identifiants des demandes fusionnées, dans l'ordre. */
  requestIds: string[];
  startDate: string;
  endDate: string;
  /** Somme des quantités facturées des demandes du bloc. */
  chargedQuantity: number;
}

/**
 * Fusionne des demandes en blocs consécutifs.
 *
 * Règles :
 * - les demandes sont triées par date de début ;
 * - deux demandes se fusionnent si la seconde commence au plus tard
 *   `maxGapDays` jours après la fin de la première : un écart de 4 jours
 *   couvre les week-ends et les jours fériés sans fusionner des congés
 *   distincts (deux semaines de congé séparées d'une semaine de travail
 *   restent deux blocs) ;
 * - les chevauchements sont fusionnés aussi (défense en profondeur : le
 *   moteur de solde les refuse, mais l'affichage ne doit pas casser) ;
 * - la durée affichée est la somme des quantités facturées (pas le nombre
 *   de jours calendaires : un bloc avec des demi-journées reste exact) ;
 * - `canJoin`, s'il est fourni, peut refuser une fusion dans la fenêtre :
 *   il reçoit la demande qui termine le bloc et la suivante.
 */
export function mergeConsecutiveRequests<T extends ConsecutiveRequest>(
  requests: readonly T[],
  maxGapDays = 4,
  canJoin?: (previous: T, next: T) => boolean,
): ConsecutiveBlock[] {
  // Un prédicat JavaScript externe doit rester dans son contexte d’exécution.
  if (!canJoin) return tempo('mergeConsecutiveRequests', [requests, maxGapDays]);
  const sorted = [...requests].sort(
    (a, b) => a.startDate.localeCompare(b.startDate) || a.endDate.localeCompare(b.endDate),
  );
  const blocks: ConsecutiveBlock[] = [];
  let tail: T | undefined;
  for (const request of sorted) {
    const last = blocks[blocks.length - 1];
    if (last && tail) {
      // Fusion si la demande commence dans la fenêtre après la fin du bloc.
      const windowEnd = addDays(last.endDate, maxGapDays);
      if (request.startDate <= windowEnd && canJoin(tail, request)) {
        last.requestIds.push(request.id);
        if (request.endDate > last.endDate) {
          last.endDate = request.endDate;
          tail = request;
        }
        last.chargedQuantity += request.chargedQuantity;
        continue;
      }
    }
    tail = request;
    blocks.push({
      requestIds: [request.id],
      startDate: request.startDate,
      endDate: request.endDate,
      chargedQuantity: request.chargedQuantity,
    });
  }
  return blocks;
}

export interface ContiguousRequest extends ConsecutiveRequest {
  startPart: DayPart;
  endPart: DayPart;
}

/**
 * Constat L13 : bloc continu qui contient `current`, pour la durée maximale
 * consécutive et le seuil de pré-validation supplémentaire. Deux demandes se
 * touchent si aucun jour travaillé (`workedDays`) ne les sépare et si aucune
 * demi-journée travaillée ne reste à la jonction. Fractionner une absence ne
 * contourne plus ces règles ; un jour travaillé entre deux absences les sépare.
 */
export function contiguousBlockFor(
  current: ContiguousRequest,
  others: readonly ContiguousRequest[],
  workedDays: ReadonlySet<string>,
): ConsecutiveBlock {
  return tempo('contiguousBlockFor', [current, others, [...workedDays]]);
}

/** Nombre de jours calendaires d'un bloc (borne utile pour l'affichage). */
export function blockCalendarDays(block: ConsecutiveBlock): number {
  return tempo('blockCalendarDays', [block.startDate, block.endDate]);
}
