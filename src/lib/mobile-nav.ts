import type { NavItemId } from '@/lib/nav-order';

/** Entrées opérationnelles regroupées sous « Plus » dans la barre mobile. */
const MORE_OPERATIONAL_IDS: readonly NavItemId[] = ['relais', 'planning-equipe', 'releve', 'pointage', 'equipe-maintenant'];

/**
 * Lot 18 : la barre mobile garde cinq emplacements (cibles d'au moins 44 px
 * et libellés lisibles sur un écran de 320 px). Quand l'équipe de la personne
 * a le pointage web, la badgeuse prend la place du calendrier, qui passe sous
 * « Plus ». `visibleIds` : entrées que les fonctions actives laissent voir.
 * `webClockTeamId` : équipe à désigner quand la badgeuse ne l'ouvrirait pas
 * d'elle-même (ce n'est pas l'équipe principale).
 */
export function mobileNavigation(input: { webClock: boolean; webClockTeamId?: string | null; visibleIds: readonly NavItemId[] }): {
  fourthSlot: 'pointage' | 'calendrier';
  moreIds: readonly NavItemId[];
  clockHref: string;
} {
  const clockHref = input.webClockTeamId ? `/pointage?teamId=${encodeURIComponent(input.webClockTeamId)}` : '/pointage';
  if (!input.webClock || !input.visibleIds.includes('pointage')) {
    return { fourthSlot: 'calendrier', moreIds: MORE_OPERATIONAL_IDS, clockHref };
  }
  return { fourthSlot: 'pointage', moreIds: ['calendrier', ...MORE_OPERATIONAL_IDS.filter((id) => id !== 'pointage')], clockHref };
}
