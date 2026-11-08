// Constat U9 : préférences d'affichage écrites par une route API, sans
// re-rendu de la page entière qu'imposait une action serveur posant un cookie.
import { handleApi } from '@/server/api';
import { savePreference } from '@/server/preferences';
import type { PrefKey } from '@/lib/prefs';

export const POST = handleApi(async (req) => {
  const body: unknown = await req.json().catch(() => null);
  const input = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const result = await savePreference(input.key as PrefKey, input.value as string, input.calendarMonth as string | undefined,
    input.calendarVisibleStart as string | undefined, input.calendarVisibleEnd as string | undefined);
  return Response.json(result, { status: result.ok ? 200 : 400 });
});
