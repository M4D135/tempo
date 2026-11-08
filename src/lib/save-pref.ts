// Enregistrement d'une préférence d'affichage depuis un composant client
// (constat U9) : POST /api/v1/prefs, sans action serveur.
import type { PrefKey, PrefSaveResult } from '@/lib/prefs';

export async function savePref(key: PrefKey, value: string, calendarMonth?: string, calendarVisibleStart?: string, calendarVisibleEnd?: string): Promise<PrefSaveResult> {
  try {
    const response = await fetch('/api/v1/prefs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, value, calendarMonth, calendarVisibleStart, calendarVisibleEnd }),
    });
    const data: unknown = await response.json().catch(() => null);
    if (data && typeof data === 'object' && 'ok' in data && typeof data.ok === 'boolean') return data as PrefSaveResult;
    return { ok: false, error: response.status === 401 ? 'Session expirée : reconnectez-vous.' : 'La préférence n’a pas été enregistrée.' };
  } catch {
    return { ok: false, error: 'La préférence n’a pas été enregistrée : vérifiez votre connexion.' };
  }
}
