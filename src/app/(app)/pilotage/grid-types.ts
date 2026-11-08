// Types partagés de la grille compacte du pilotage. Volontairement simples
// pour rester sérialisables entre le composant serveur et ses appelants.

import type { CalendarPresenceState } from '@/server/domain/presence';

export interface GridHalf {
  morning: CalendarPresenceState;
  afternoon: CalendarPresenceState;
}

export interface GridMember {
  id: string;
  name: string;
  avatarEmoji: string | null;
  avatarColor: string | null;
  avatarImage: string | null;
  avatarZoom: number;
  avatarOffsetX: number;
  avatarOffsetY: number;
  /** État du jour actuel : colorise le nom (vert = présent, rouge = absent). */
  todayState: 'present' | 'tentative' | 'away' | 'not_scheduled';
  halves: GridHalf[];
}
