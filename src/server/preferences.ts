// Module serveur — écriture des préférences d'affichage. Constat U9 : appelé
// par la route POST /api/v1/prefs (fetch depuis les composants client), et
// non plus par une action serveur : une action qui pose un cookie fait
// re-rendre toute la page et ses layouts pour un simple réglage d'affichage.
// Le cookie, toujours httpOnly, est relu côté serveur au prochain rendu.

import { cookies } from 'next/headers';
import { z } from 'zod';
import { PREF_KEYS, type PrefKey } from '@/lib/prefs';
import { requireUser } from '@/server/auth';
import { db } from '@/server/db';
import { addDays, isValidISODate, todayISO } from '@/lib/dates';
import { CALENDAR_MY_TEAMS, resolveCalendarTeam } from '@/server/domain/calendar-access';
import { loadCalendarTeamAccess } from '@/server/services/calendar-page-access';
import { encodeCalendarChoice, parseCalendarChoice } from '@/server/domain/calendar-display';

const ALLOWED = new Set<string>(PREF_KEYS);

export type { PrefSaveResult } from '@/lib/prefs';
import type { PrefSaveResult } from '@/lib/prefs';

const VALUE_LIMITS: Partial<Record<PrefKey, number>> = {
  // Trois raccourcis de 30 + 120 caractères, séparateurs compris : 457 max.
  'nav:liens': 512,
};

// Constat S6 : arguments nus validés en tête.
const prefInput = z.object({ key: z.string().max(40), value: z.string().max(512), calendarMonth: z.string().max(7).optional(),
  calendarVisibleStart: z.string().max(10).optional(), calendarVisibleEnd: z.string().max(10).optional() });

export async function savePreference(
  rawKey: PrefKey,
  rawValue: string,
  rawCalendarMonth?: string,
  rawCalendarVisibleStart?: string,
  rawCalendarVisibleEnd?: string,
): Promise<PrefSaveResult> {
  const parsed = prefInput.safeParse({ key: rawKey, value: rawValue, calendarMonth: rawCalendarMonth, calendarVisibleStart: rawCalendarVisibleStart, calendarVisibleEnd: rawCalendarVisibleEnd });
  if (!parsed.success) return { ok: false, error: 'Préférence invalide.' };
  const { value, calendarMonth, calendarVisibleStart, calendarVisibleEnd } = parsed.data;
  const key = parsed.data.key as PrefKey;
  if (!ALLOWED.has(key)) return { ok: false, error: 'Préférence inconnue.' };
  if (value.length > (VALUE_LIMITS[key] ?? 400)) {
    return { ok: false, error: 'Cette préférence est trop longue pour être enregistrée.' };
  }
  const user = await requireUser();
  let normalizedValue = value;
  if (key === 'cal:vue') {
    // Couple « affichage-periode » ; les anciennes vues uniques sont relues
    // puis réécrites dans le nouveau format, au profil comme au cookie.
    const choice = parseCalendarChoice(value);
    if (!choice) return { ok: false, error: 'Affichage du calendrier inconnu.' };
    normalizedValue = encodeCalendarChoice(choice);
    await db.user.update({ where: { id: user.id }, data: { calendarView: normalizedValue } });
  }
  if (key === 'cal:equipe') {
    const today = todayISO(user.timezone);
    const month = calendarMonth && /^\d{4}-\d{2}$/.test(calendarMonth)
      ? calendarMonth
      : today.slice(0, 7);
    const monthStart = `${month}-01`;
    const nextMonthStart = monthStart.slice(5, 7) === '12'
      ? `${Number(monthStart.slice(0, 4)) + 1}-01-01`
      : `${monthStart.slice(0, 4)}-${String(Number(monthStart.slice(5, 7)) + 1).padStart(2, '0')}-01`;
    const visiblePeriodIsValid = !!calendarVisibleStart
      && !!calendarVisibleEnd
      && isValidISODate(calendarVisibleStart)
      && isValidISODate(calendarVisibleEnd)
      && calendarVisibleStart <= calendarVisibleEnd;
    const accessContext = await loadCalendarTeamAccess(
      user,
      visiblePeriodIsValid
        ? { start: calendarVisibleStart, end: calendarVisibleEnd }
        : { start: monthStart, end: addDays(nextMonthStart, -1) },
    );
    if (accessContext.access === 'NONE') {
      return { ok: false, error: 'Aucune équipe accessible pour cette période.' };
    }

    const selection = resolveCalendarTeam({
      access: accessContext.access,
      allowedTeamIds: accessContext.teams.map((team) => team.id),
      requestedTeam: value,
      accountTeamId: user.calendarTeamId,
      primaryTeamId: user.primaryTeamId,
      allowMyTeams: true,
    });
    const teamId = selection.teamId;
    await db.user.update({ where: { id: user.id }, data: { calendarTeamId: teamId } });
    normalizedValue = teamId
      ?? (selection.myTeams ? CALENDAR_MY_TEAMS : accessContext.access === 'ALL' ? 'toutes' : '');
  }
  const jar = await cookies();
  if (key === 'cal:equipe' && normalizedValue === '') {
    jar.delete(`tempo:pref:${key}`);
    return { ok: true };
  }
  jar.set(`tempo:pref:${key}`, normalizedValue, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 365 * 24 * 3600,
  });
  return { ok: true };
}
