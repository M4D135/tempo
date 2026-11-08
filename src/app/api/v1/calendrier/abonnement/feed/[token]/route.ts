// Flux ICS public par token secret (consommé par Google Agenda/Outlook/Apple).
// Aucune authentification par cookie : la résolution se fait par hash du token.
// Le scope stocké est reborné à chaque GET par les droits ACL courants.
// Confidentialité : aucun anniversaire n'est inclus dans ce flux externe.

import { db } from '@/server/db';
import { audit } from '@/server/services/audit';
import { resolveSubscription } from '@/server/services/calendar-subscription';
import { buildLeaveRequestWhere } from '@/lib/calendar-scope';
import { buildIcsCalendar, type IcsEvent } from '@/lib/ics';
import { addDays, todayISO } from '@/lib/dates';
import { listActiveTeamIdsForUserPeriod } from '@/server/services/team-scope';
import { listVisibleTeamEventOccurrencesForScope } from '@/server/services/team-events';
import { publicRouteLimited } from '@/server/api';

export const dynamic = 'force-dynamic'; // jamais de cache statique

export async function GET(req: Request, ctx: { params: Promise<{ token: string }> }) {
  // Constat S4 : route publique, budget dédié par adresse IP (un agenda relit
  // le flux quelques fois par heure).
  if (publicRouteLimited(req, 'ics-feed', 120)) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
  const params = await ctx.params;
  const token = params.token;
  if (!token) return new Response(null, { status: 404 });

  const resolved = await resolveSubscription(token);
  if (!resolved) {
    // 404 silencieux : un token deviné ne révèle rien.
    return new Response(null, { status: 404 });
  }

  const user = await db.user.findFirst({
    where: {
      id: resolved.userId,
      organizationId: resolved.organizationId,
      status: 'ACTIVE',
    },
    select: {
      id: true,
      primaryTeamId: true,
      organizationId: true,
      timezone: true,
    },
  });
  if (!user) return new Response(null, { status: 404 });

  const period = {
    start: addDays(todayISO(user.timezone), -60),
    end: '2100-12-31',
  };
  const teamIds = resolved.scope === 'TEAM'
    ? await listActiveTeamIdsForUserPeriod({
        organizationId: user.organizationId,
        userId: user.id,
        period,
      })
    : [];
  const where = buildLeaveRequestWhere(user, resolved.scope, { period, teamIds });

  const requests = await db.leaveRequest.findMany({
    where,
    select: {
      id: true,
      startDate: true,
      endDate: true,
      startPart: true,
      endPart: true,
      user: { select: { firstName: true, lastName: true } },
      leaveType: { select: { label: true, privacyLevel: true } },
    },
    orderBy: { startDate: 'asc' },
    take: 2000,
  });

  const absenceEvents: IcsEvent[] = requests.map((r) => {
    const name = `${r.user.firstName} ${r.user.lastName}`;
    // Le type n'est visible que s'il est public — jamais le motif.
    const label = r.leaveType.privacyLevel === 'PUBLIC' ? r.leaveType.label : 'Absent';
    return {
      uid: `tempo-${r.id}@tempo.estrasse.fr`,
      startDate: r.startDate,
      endDate: r.endDate,
      startPart: r.startPart,
      endPart: r.endPart,
      summary: `${name} — ${label}`,
    };
  });
  const visibleTeamEvents = await listVisibleTeamEventOccurrencesForScope(
    user,
    { ...period, scope: resolved.scope },
  );
  const teamEventOccurrences: IcsEvent[] = visibleTeamEvents
    .slice(0, 2_000)
    .map(({ event, occurrence }) => ({
      uid: `tempo-team-event-${event.id}-${occurrence.startDate}@tempo.estrasse.fr`,
      startDate: occurrence.startDate,
      endDate: occurrence.endDate,
      startPart: occurrence.startPart,
      endPart: occurrence.endPart,
      // Pas de description ni d'autre donnée interne dans un flux par URL.
      summary: `Équipe — ${event.title}`,
    }));
  const events = [...absenceEvents, ...teamEventOccurrences];

  const ics = buildIcsCalendar(events, 'Tempo — équipe et absences') + '\r\n';

  await audit({
    organizationId: user.organizationId,
    actorId: user.id,
    action: 'export.calendar_subscription',
    subjectType: 'CalendarSubscription',
    data: {
      count: events.length,
      absenceCount: absenceEvents.length,
      teamEventCount: teamEventOccurrences.length,
      scope: resolved.scope,
    },
  });

  return new Response(ics, {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'inline; filename="tempo-calendrier.ics"',
      // Un ancien périmètre ne doit jamais survivre dans un cache après une
      // rétrogradation, une désactivation ou une révocation.
      'Cache-Control': 'private, no-store, max-age=0',
    },
  });
}
